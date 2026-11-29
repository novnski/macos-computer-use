//! A probe that keeps its telemetry writer alive until this suite tells it to stop.
use super::{backpressure::Unread, process::exited, trace::Receipt};
use anyhow::{Context, Result, bail};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, ChildStderr, ChildStdin, Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};

enum Stderr {
    /// Unread for the holder's whole life unless released.
    Blocked(Option<Unread>),
    Piped(Option<ChildStderr>),
}

pub(super) struct Holder {
    child: Child,
    /// The trace file the holder's writer actually owns.
    pub file: String,
    stdin: Option<ChildStdin>,
    output: Option<thread::JoinHandle<String>>,
    stderr: Stderr,
}

impl Holder {
    /// `command` already carries the probe, its mode and its environment.
    pub fn start(mut command: Command, blocked: Option<Unread>) -> Result<Self> {
        let mode = command
            .get_args()
            .next()
            .map(|mode| mode.to_string_lossy().into_owned())
            .unwrap_or_default();
        command.stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut blocked = blocked;
        match &mut blocked {
            Some(fifo) => command.stderr(fifo.writer()?),
            None => command.stderr(Stdio::piped()),
        };
        let mut child = command.spawn()?;
        drop(command);
        let stdout = child
            .stdout
            .take()
            .context("holder stdout pipe was not created")?;
        let stdin = child
            .stdin
            .take()
            .context("holder stdin pipe was not created")?;
        let stderr = match blocked {
            Some(fifo) => Stderr::Blocked(Some(fifo)),
            None => Stderr::Piped(child.stderr.take()),
        };
        let (first, ready) = mpsc::channel();
        let output = thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut text = String::new();
            if reader.read_line(&mut text).is_ok() && text.ends_with('\n') {
                let _ = first.send(text.clone());
            }
            drop(first);
            let _ = reader.read_to_string(&mut text);
            text
        });
        let mut holder = Self {
            child,
            file: String::new(),
            stdin: Some(stdin),
            output: Some(output),
            stderr,
        };
        let line = match ready.recv_timeout(Duration::from_secs(5)) {
            Ok(line) => line,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                holder.abandon();
                bail!("{mode} holder did not become ready");
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let status = exited(&mut holder.child, Duration::from_secs(1))?;
                holder.abandon();
                bail!("{mode} holder exited {status:?} before it was ready");
            }
        };
        let receipt: Receipt = match serde_json::from_str(line.trim()) {
            Ok(receipt) => receipt,
            Err(error) => {
                holder.abandon();
                return Err(error).context("holder readiness line");
            }
        };
        holder.file = receipt.file.unwrap_or_default();
        Ok(holder)
    }

    /// Begin reading the holder's stderr, which unblocks a writer waiting on it.
    pub fn release_stderr(&mut self) {
        match &mut self.stderr {
            Stderr::Blocked(Some(fifo)) => fifo.drain(),
            Stderr::Blocked(None) => {}
            Stderr::Piped(pipe) => {
                if let Some(mut pipe) = pipe.take() {
                    thread::spawn(move || io::copy(&mut pipe, &mut io::sink()));
                }
            }
        }
    }

    /// Everything the holder printed, available once it has exited.
    pub fn output(&mut self) -> Result<String> {
        self.output
            .take()
            .context("holder output was already read")?
            .join()
            .ok()
            .context("holder stdout reader failed")
    }

    /// Ask the holder to stop by line, as its protocol expects, and wait for it. Safe to repeat.
    pub fn stop(&mut self) -> Result<()> {
        let mut result = Ok(());
        if self.child.try_wait()?.is_none() {
            if let Some(mut stdin) = self.stdin.take() {
                let _ = stdin.write_all(b"stop\n");
            }
            if exited(&mut self.child, Duration::from_secs(5))?.is_none() {
                self.child.kill()?;
                self.child.wait()?;
                result = Err(anyhow::anyhow!("holder did not stop"));
            }
        }
        self.stdin = None;
        if let Stderr::Blocked(fifo) = &mut self.stderr
            && let Some(fifo) = fifo.take()
        {
            fifo.close(Duration::from_secs(1))?;
        }
        result
    }

    fn abandon(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Stderr::Blocked(fifo) = &mut self.stderr
            && let Some(fifo) = fifo.take()
        {
            let _ = fifo.close(Duration::from_secs(1));
        }
    }
}

impl Drop for Holder {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(None)) {
            self.abandon();
        }
    }
}

/// The FIFO that keeps a holder's stderr unread, for the two modes that depend on it.
pub(super) fn blocked_stderr(file: &Path, mode: &str) -> Result<Option<Unread>> {
    if !matches!(mode, "shutdown-pending" | "owner-lifetime") {
        return Ok(None);
    }
    let mut name = file.as_os_str().to_owned();
    name.push(".stderr.pipe");
    Ok(Some(Unread::create(name.into())?))
}
