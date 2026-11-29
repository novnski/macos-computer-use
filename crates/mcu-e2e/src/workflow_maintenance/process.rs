//! Bounded child processes with both pipes drained while the child runs.
use anyhow::{Context, Result, bail};
use std::{
    io::{self, Read},
    os::unix::process::ExitStatusExt,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

/// The frozen suite's bound for one developer command.
pub(super) const DEVELOPER: Duration = Duration::from_secs(60);
/// The frozen suite's bound for one supervised timeout or rescue command.
pub(super) const SUPERVISED: Duration = Duration::from_secs(120);

pub(super) struct Output {
    pub exit: i32,
    pub stdout: String,
    pub stderr: String,
}

impl Output {
    pub fn text(&self) -> String {
        format!("{}{}", self.stdout, self.stderr)
    }
}

fn drain(mut pipe: impl Read + Send + 'static) -> mpsc::Receiver<io::Result<Vec<u8>>> {
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = send.send(pipe.read_to_end(&mut bytes).map(|_| bytes));
    });
    receive
}

pub(super) fn capture(command: &mut Command, limit: Duration) -> Result<Output> {
    let label = format!("{command:?}");
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("starting {label}"))?;
    let stdout = drain(child.stdout.take().context("missing stdout pipe")?);
    let stderr = drain(child.stderr.take().context("missing stderr pipe")?);
    let deadline = Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            bail!("{label} exceeded {}s", limit.as_secs());
        }
        thread::sleep(Duration::from_millis(10));
    };
    // A descendant that outlives its parent can keep a pipe open. Report that
    // instead of waiting for a process this suite was meant to prove gone.
    let read = |pipe: mpsc::Receiver<io::Result<Vec<u8>>>, name: &str| -> Result<String> {
        let bytes = pipe
            .recv_timeout(Duration::from_secs(10))
            .with_context(|| format!("{label} exited but its {name} is still open"))??;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    Ok(Output {
        exit: status
            .code()
            .or_else(|| status.signal().map(|signal| 128 + signal))
            .context("child ended without an exit status")?,
        stdout: read(stdout, "stdout")?,
        stderr: read(stderr, "stderr")?,
    })
}
