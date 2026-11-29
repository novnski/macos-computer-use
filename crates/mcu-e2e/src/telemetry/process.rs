//! Children of the telemetry suite: each is bounded, and each exit is read back.
use anyhow::{Context, Result, ensure};
use std::{
    io::Read,
    os::unix::process::ExitStatusExt,
    process::{Child, Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) struct Finished {
    pub code: Option<i32>,
    pub signal: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    /// The bound ended the child. Its status is then the status of that termination.
    pub timed_out: bool,
}
impl Finished {
    pub fn succeeded(&self) -> bool {
        self.code == Some(0) && !self.timed_out
    }
}

fn collect(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.read_to_end(&mut bytes);
        String::from_utf8_lossy(&bytes).into_owned()
    })
}

/// Wait for `child` until `limit`. Returns `None` when it is still running.
pub(super) fn exited(child: &mut Child, limit: Duration) -> Result<Option<ExitStatus>> {
    let end = Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if Instant::now() >= end {
            return Ok(None);
        }
        thread::sleep(Duration::from_millis(5));
    }
}

/// Run to completion with both streams captured. A child that outlives `limit` is terminated.
pub(super) fn capture(command: &mut Command, limit: Option<Duration>) -> Result<Finished> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("start {}", command.get_program().to_string_lossy()))?;
    let stdout = collect(child.stdout.take().context("missing child stdout")?);
    let stderr = collect(child.stderr.take().context("missing child stderr")?);
    let mut timed_out = false;
    let status = match limit {
        None => child.wait()?,
        Some(limit) => match exited(&mut child, limit)? {
            Some(status) => status,
            None => {
                timed_out = true;
                unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
                match exited(&mut child, Duration::from_secs(5))? {
                    Some(status) => status,
                    None => {
                        child.kill()?;
                        child.wait()?
                    }
                }
            }
        },
    };
    Ok(Finished {
        code: status.code(),
        signal: status.signal(),
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
        timed_out,
    })
}

/// The command must exit 0 within its bound.
pub(super) fn succeed(command: &mut Command, limit: Option<Duration>) -> Result<Finished> {
    let done = capture(command, limit)?;
    ensure!(
        done.succeeded(),
        "{:?} {:?}: exit {:?}, signal {:?}, timed out {}: {}",
        command.get_program(),
        command.get_args().collect::<Vec<_>>(),
        done.code,
        done.signal,
        done.timed_out,
        done.stderr.trim()
    );
    Ok(done)
}

/// The command must fail: a non-zero exit, a signal, or termination at its bound.
pub(super) fn reject(command: &mut Command, limit: Duration, what: &str) -> Result<Finished> {
    let done = capture(command, Some(limit))?;
    ensure!(!done.succeeded(), "{what}: the probe accepted it");
    Ok(done)
}
