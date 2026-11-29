//! The visible waits fixture: built in the run directory, opened in front, changed through its
//! own command files and read back from the state file it writes.

use crate::ax_app::checked;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::ErrorKind,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    thread::sleep,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub(super) const BUNDLE: &str = "dev.novnski.macos-computer-use.fixture.waits";
const EXECUTABLE: &str = "waits-fixture";

pub(super) fn now_ms() -> Result<f64> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs_f64() * 1000.0)
}

pub(super) fn eventually<T>(
    label: &str,
    limit_ms: u64,
    mut read: impl FnMut() -> Result<Option<T>>,
) -> Result<T> {
    let deadline = Instant::now() + Duration::from_millis(limit_ms);
    loop {
        if let Some(value) = read()? {
            return Ok(value);
        }
        ensure!(Instant::now() < deadline, "timed out waiting for {label}");
        sleep(Duration::from_millis(25));
    }
}

/// libproc names the executable of this exact PID, so no signal can reach a reused one.
fn owns(pid: i32, binary: &Path) -> bool {
    if pid <= 1 {
        return false;
    }
    let mut buffer = [0u8; 4096];
    let length =
        unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    length > 0
        && buffer.get(..length as usize).is_some_and(|bytes| {
            binary.as_os_str().as_bytes() == bytes.strip_suffix(&[0]).unwrap_or(bytes)
        })
}

pub(super) struct Fixture {
    app: PathBuf,
    binary: PathBuf,
    state: PathBuf,
    sequence: u32,
    stopped: bool,
    pub(super) pid: i32,
}

impl Fixture {
    pub(super) fn stage(root: &Path, dir: &Path) -> Result<Self> {
        let app = dir.join("Waits Fixture.app");
        let mac = app.join("Contents/MacOS");
        fs::create_dir_all(&mac)?;
        let binary = mac.join(EXECUTABLE);
        checked(
            Command::new("/usr/bin/xcrun")
                .current_dir(root)
                .args(["swiftc", "-swift-version", "5", "-framework", "AppKit"])
                .arg("e2e/WaitsFixture.swift")
                .arg("-o")
                .arg(&binary),
        )?;
        fs::write(
            app.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{BUNDLE}</string><key>CFBundleName</key><string>Waits Fixture</string><key>CFBundleExecutable</key><string>{EXECUTABLE}</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>"#
            ),
        )?;
        // Staged exactly as the frozen suite staged it: compiled, given an Info.plist, and left
        // with the linker's own signature. This runner performs no signing step.
        Ok(Self {
            app,
            binary: binary.canonicalize()?,
            state: dir.join("private/fixture.json"),
            sequence: 0,
            stopped: true,
            pid: 0,
        })
    }

    /// Opens the fixture as an ordinary foreground app. No `-g`: its window must be in front.
    pub(super) fn open(&mut self) -> Result<()> {
        checked(
            Command::new("/usr/bin/open")
                .arg("-n")
                .arg(&self.app)
                .arg("--args")
                .arg(&self.state),
        )?;
        self.stopped = false;
        let state = eventually("fixture launch", 15_000, || {
            Ok(self
                .read_if_present()?
                .filter(|state| state["pid"].as_i64().is_some_and(|pid| pid > 1)))
        })?;
        let pid = i32::try_from(state["pid"].as_i64().context("fixture pid")?)?;
        ensure!(
            owns(pid, &self.binary),
            "fixture PID does not own the launched binary"
        );
        ensure!(
            state["bundleId"] == BUNDLE,
            "fixture reported another bundle identifier"
        );
        self.pid = pid;
        Ok(())
    }

    fn read_if_present(&self) -> Result<Option<Value>> {
        match fs::read(&self.state) {
            Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) fn read(&self) -> Result<Value> {
        self.read_if_present()?.context("fixture state is missing")
    }

    pub(super) fn events(&self) -> Result<usize> {
        Ok(self.read()?["events"]
            .as_array()
            .context("fixture events")?
            .len())
    }

    /// Tab-separated command, its delay last, renamed into place so it is never read half-written.
    pub(super) fn command(&mut self, parts: &[&str], delay_ms: u64) -> Result<()> {
        self.sequence += 1;
        let private = self.state.parent().context("fixture state directory")?;
        let temporary = private.join(format!("command-{}", self.sequence));
        fs::write(&temporary, format!("{}\t{delay_ms}", parts.join("\t")))?;
        let mut target = self.state.clone().into_os_string();
        target.push(format!(".cmd.{}", self.sequence));
        fs::rename(temporary, target)?;
        Ok(())
    }

    /// The fixture's own wall-clock time for a change recorded at or after `since_ms`.
    pub(super) fn event(&self, name: &str, since_ms: f64) -> Result<f64> {
        eventually(&format!("fixture event {name}"), 10_000, || {
            Ok(self.read()?["events"].as_array().and_then(|events| {
                events.iter().rev().find_map(|event| {
                    let at = event["at"].as_f64()?;
                    (event["name"] == name && at >= since_ms).then_some(at)
                })
            }))
        })
    }

    fn gone(&self) -> bool {
        !owns(self.pid, &self.binary)
    }

    /// Asks the fixture to quit and observes the exit. Signals reach only this run's binary.
    pub(super) fn quit(&mut self) -> Result<Value> {
        if self.stopped || self.pid <= 1 {
            return Ok(json!({"pid":self.pid,"started":false}));
        }
        self.command(&["quit"], 0)?;
        let mut signalled = Value::Null;
        if eventually("fixture exit", 5_000, || Ok(self.gone().then_some(()))).is_err() {
            for (name, signal) in [("TERM", libc::SIGTERM), ("KILL", libc::SIGKILL)] {
                if self.gone() {
                    break;
                }
                unsafe { libc::kill(self.pid, signal) };
                signalled = json!(name);
                let _ = eventually("fixture exit", 3_000, || Ok(self.gone().then_some(())));
            }
        }
        ensure!(self.gone(), "fixture {} is still running", self.pid);
        self.stopped = true;
        Ok(json!({"pid":self.pid,"quitOnCommand":signalled.is_null(),"signal":signalled}))
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.stopped {
            return;
        }
        if self.pid <= 1 {
            // Opened, but the launch readback failed: take the PID the fixture itself wrote.
            self.pid = self
                .read_if_present()
                .ok()
                .flatten()
                .and_then(|state| i32::try_from(state["pid"].as_i64()?).ok())
                .unwrap_or(0);
        }
        if !self.gone() {
            unsafe { libc::kill(self.pid, libc::SIGKILL) };
        }
    }
}
