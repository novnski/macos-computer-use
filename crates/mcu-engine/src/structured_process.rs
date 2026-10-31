//! Nonblocking bounded pipes avoid waiting forever for a grandchild holding stdout open.
use super::*;
use std::{
    io::Read,
    process::{Command, Stdio},
};
struct ChildGuard(std::process::Child);
impl std::ops::Deref for ChildGuard {
    type Target = std::process::Child;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
impl std::ops::DerefMut for ChildGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
pub(super) struct Output {
    pub status: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
    pub ended: Option<EngineError>,
    pub elapsed_ms: u128,
}
pub(super) fn run(
    path: &Path,
    args: &[String],
    timeout: Duration,
    max: usize,
    checkpoint: impl Fn() -> Result<(), EngineError>,
) -> Result<Output, EngineError> {
    use std::os::fd::AsRawFd;
    checkpoint()?;
    let mut child = ChildGuard(
        Command::new(path)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                failure(
                    "shortcuts_unavailable",
                    format!("Could not start {}: {e}", path.display()),
                    "none",
                )
            })?,
    );
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| io("Missing stdout pipe"))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| io("Missing stderr pipe"))?;
    for fd in [stdout.as_raw_fd(), stderr.as_raw_fd()] {
        // SAFETY: these descriptors are owned pipe ends. Only the nonblocking status bit changes.
        if unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io("Could not make process output nonblocking"));
        }
    }
    let started = Instant::now();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let mut truncated = false;
    let mut ended = None;
    let status = loop {
        drain(&mut stdout, &mut out, max, &mut truncated);
        drain(&mut stderr, &mut err, max, &mut truncated);
        if let Some(status) = child.try_wait().map_err(io)? {
            break status.code().unwrap_or(-1);
        }
        if let Err(error) = checkpoint() {
            ended = Some(error);
        } else if started.elapsed() >= timeout {
            ended = Some(failure(
                "timeout",
                "The process deadline expired.",
                "unknown",
            ));
        }
        if ended.is_some() {
            let _ = child.kill();
            break child.wait().map_err(io)?.code().unwrap_or(-1);
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    drain(&mut stdout, &mut out, max, &mut truncated);
    drain(&mut stderr, &mut err, max, &mut truncated);
    Ok(Output {
        status,
        stdout: out,
        stderr: err,
        truncated,
        ended,
        elapsed_ms: started.elapsed().as_millis(),
    })
}
fn drain(reader: &mut impl Read, destination: &mut Vec<u8>, max: usize, truncated: &mut bool) {
    let mut buffer = [0; 8192];
    // A noisy process cannot starve the cancellation/deadline checkpoint.
    for _ in 0..64 {
        match reader.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let keep = n.min(max.saturating_sub(destination.len()));
                destination.extend_from_slice(&buffer[..keep]);
                *truncated |= keep < n;
            }
        }
    }
}
