//! The app engine host as an owned child: observed exit, bounded stop, group-only escalation.
use super::support::{checked, eventually};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command, ExitStatus},
    thread,
    time::{Duration, Instant},
};

/// The directly spawned app process. It leads its own session, so its process group contains
/// only this run's descendants.
pub(super) struct Host {
    child: Child,
    pid: i32,
    stop: PathBuf,
    stderr: PathBuf,
    stop_file_written: bool,
}
impl Host {
    /// Take ownership of the just-spawned session leader.
    pub fn adopt(child: Child, stop: PathBuf, stderr: PathBuf) -> Result<Self> {
        Ok(Self {
            pid: i32::try_from(child.id())?,
            child,
            stop,
            stderr,
            stop_file_written: false,
        })
    }

    pub fn exited(&mut self) -> Result<Option<ExitStatus>> {
        Ok(self.child.try_wait()?)
    }

    /// The last 4000 bytes the app wrote to standard error.
    pub fn errors(&self) -> String {
        let bytes = fs::read(&self.stderr).unwrap_or_default();
        String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(4000)..]).into_owned()
    }

    fn group(&self) -> Result<Vec<i32>> {
        let listing = checked(
            Command::new("/bin/ps").args(["-axo", "pid=,pgid="]),
            Duration::from_secs(10),
        )?;
        Ok(listing
            .lines()
            .filter_map(|row| {
                let mut fields = row.split_whitespace().map(str::parse::<i32>);
                match (fields.next(), fields.next()) {
                    (Some(Ok(pid)), Some(Ok(group))) if group == self.pid => Some(pid),
                    _ => None,
                }
            })
            .collect())
    }

    /// Ask through the stop file, wait for the observed exit, and escalate only to the owned
    /// process group. A clean exit and an empty group are both required.
    pub fn stop(&mut self) -> Result<Value> {
        if self.exited()?.is_none() {
            fs::write(&self.stop, "stop\n")?;
            self.stop_file_written = true;
            let waited = eventually("engine stopped", || self.exited(), Option::is_some);
            if let Err(error) = waited {
                // The directly spawned child remains our identity until its exit is observed.
                // Its group contains only suite-owned descendants; never signal an app by name.
                if self.exited()?.is_none() {
                    unsafe { libc::kill(-self.pid, libc::SIGKILL) };
                }
                eventually(
                    "owned engine group reaped",
                    || self.exited(),
                    Option::is_some,
                )?;
                return Err(error.context(format!("engine stderr: {}", self.errors())));
            }
        }
        let status = self
            .exited()?
            .context("engine exit status was not observed")?;
        ensure!(
            status.code() == Some(0),
            "engine exit: {status}: {}",
            self.errors()
        );
        let remaining = self.group()?;
        ensure!(
            remaining.is_empty(),
            "no owned engine process-group descendants remain: {remaining:?}"
        );
        Ok(json!({
            "pid": self.pid,
            "exitCode": status.code(),
            "stopFileWritten": self.stop_file_written,
            "processGroupMembers": remaining,
        }))
    }
}
impl Drop for Host {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        let _ = fs::write(&self.stop, "stop\n");
        let end = Instant::now() + Duration::from_secs(2);
        while Instant::now() < end {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(25));
        }
        // Still the unreaped direct child, so its PID and group cannot have been reused.
        unsafe { libc::kill(-self.pid, libc::SIGKILL) };
        let _ = self.child.wait();
    }
}
