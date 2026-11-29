//! The Perception Fingerprint Fixture: its bundles, its own state file and its command file.
use crate::ax_app::checked;
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs, io,
    io::Write,
    os::unix::{ffi::OsStrExt, fs::OpenOptionsExt},
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

pub(super) const BUNDLE: &str = "dev.novnski.macos-computer-use.fixture.fingerprint";
const EXECUTABLE: &str = "Contents/MacOS/fingerprint-fixture";

fn runs(pid: i32, binary: &Path) -> bool {
    if pid <= 1 {
        return false;
    }
    let mut path = [0u8; 4096];
    // libproc names the executable behind the PID before it is trusted or signalled.
    let n = unsafe { libc::proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    n > 0
        && path
            .get(..n as usize)
            .is_some_and(|b| binary.as_os_str().as_bytes() == b.strip_suffix(&[0]).unwrap_or(b))
}
/// Existence only: signal 0 delivers nothing.
fn alive(pid: i32) -> bool {
    pid > 1
        && (unsafe { libc::kill(pid, 0) } == 0
            || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH))
}
fn gone(mut running: impl FnMut() -> bool, wait: Duration, step: u64) -> bool {
    let end = Instant::now() + wait;
    while running() {
        if Instant::now() >= end {
            return false;
        }
        thread::sleep(Duration::from_millis(step));
    }
    true
}
fn bundle(app: &Path, identifier: &str, name: &str) -> Result<()> {
    fs::write(
        app.join("Contents/Info.plist"),
        format!(
            r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{identifier}</string><key>CFBundleName</key><string>{name}</string><key>CFBundleExecutable</key><string>fingerprint-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#
        ),
    )?;
    // Ad-hoc signing is reachable only after the caller proved this is the test VM.
    checked(
        Command::new("/usr/bin/codesign")
            .args(["--force", "--sign", "-", "--timestamp=none"])
            .arg(app),
    )?;
    checked(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(app),
    )?;
    Ok(())
}

pub(super) struct Fixture {
    pub pid: i32,
    pub binary: PathBuf,
    app: PathBuf,
    state: PathBuf,
    launched: bool,
}

impl Fixture {
    /// The listed fixture, compiled where the product's fixture-only diagnostics expect it.
    pub fn listed(root: &Path, dir: &Path) -> Result<Self> {
        let app = root.join("build/Perception Fingerprint Fixture.app");
        fs::create_dir_all(app.join("Contents/MacOS"))?;
        let binary = app.join(EXECUTABLE);
        checked(
            Command::new("/usr/bin/xcrun")
                .current_dir(root)
                .args(["swiftc", "-swift-version", "5", "-framework", "AppKit"])
                .args(["e2e/PerceptionFingerprintFixture.swift", "-o"])
                .arg(&binary),
        )?;
        bundle(&app, BUNDLE, "Perception Fingerprint Fixture")?;
        Ok(Self {
            pid: 0,
            binary: binary.canonicalize()?,
            app,
            state: dir.join("fixture.json"),
            launched: false,
        })
    }

    /// The same executable under a bundle identifier the product does not list.
    pub fn unlisted(dir: &Path, listed: &Path) -> Result<Self> {
        let app = dir.join("non-whitelisted-fingerprint.app");
        fs::create_dir_all(app.join("Contents/MacOS"))?;
        let binary = app.join(EXECUTABLE);
        fs::copy(listed, &binary)?;
        bundle(
            &app,
            "dev.novnski.macos-computer-use.fixture.fingerprint-unlisted",
            "Unlisted Fingerprint Fixture",
        )?;
        let state = dir.join("non-whitelisted-fingerprint-state.json");
        for path in [
            state.clone(),
            state.with_extension("json.cmd"),
            state.with_extension("json.cmd.tmp"),
        ] {
            match fs::symlink_metadata(&path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => bail!(e),
                Ok(_) => bail!("diagnostic fixture state path already exists"),
            }
        }
        Ok(Self {
            pid: 0,
            binary: binary.canonicalize()?,
            app,
            state,
            launched: false,
        })
    }

    /// LaunchServices starts the app behind the user's front application.
    pub fn open(&mut self, poll_ms: u64) -> Result<()> {
        self.launched = true;
        checked(
            Command::new("/usr/bin/open")
                .args(["-g", "-n"])
                .arg(&self.app)
                .arg("--args")
                .arg(&self.state),
        )?;
        let end = Instant::now() + Duration::from_secs(15);
        let pid = loop {
            if let Some(pid) = self.state().ok().and_then(|s| s["pid"].as_i64())
                && pid > 0
            {
                break i32::try_from(pid)?;
            }
            ensure!(Instant::now() < end, "fixture did not identify itself");
            thread::sleep(Duration::from_millis(poll_ms));
        };
        ensure!(
            runs(pid, &self.binary),
            "fixture PID {pid} does not own the launched binary"
        );
        self.pid = pid;
        Ok(())
    }

    /// What the fixture itself recorded, independent of the product under test.
    pub fn state(&self) -> Result<Value> {
        serde_json::from_slice(&fs::read(&self.state).context("fixture state is unreadable")?)
            .context("fixture state is not JSON")
    }

    pub fn until(&self, label: &str, check: impl Fn(&Value) -> bool) -> Result<Value> {
        let end = Instant::now() + Duration::from_secs(5);
        loop {
            let current = self.state()?;
            if check(&current) {
                return Ok(current);
            }
            ensure!(Instant::now() < end, "{label}: {current}");
            thread::sleep(Duration::from_millis(30));
        }
    }

    fn command_path(&self) -> PathBuf {
        self.state.with_extension("json.cmd")
    }

    /// Publish one command atomically; the fixture removes the file when it takes it.
    pub fn send(&self, text: &str) -> Result<()> {
        let temp = self.state.with_extension("json.cmd.tmp");
        fs::write(&temp, text)?;
        fs::rename(temp, self.command_path())?;
        Ok(())
    }

    /// Send and wait until the fixture has taken the command, so a later one cannot overwrite it.
    pub fn command(&self, text: &str) -> Result<()> {
        self.send(text)?;
        let path = self.command_path();
        ensure!(
            gone(
                || fs::symlink_metadata(&path).is_ok(),
                Duration::from_secs(5),
                10
            ),
            "fixture never took command {text}"
        );
        Ok(())
    }

    /// End the listed fixture this run launched and identified.
    pub fn stop(&mut self) -> Result<()> {
        if !self.launched {
            return Ok(());
        }
        let pids = if self.pid > 1 {
            vec![self.pid]
        } else {
            checked(Command::new("/bin/ps").args(["-axo", "pid="]))?
                .split_whitespace()
                .filter_map(|pid| pid.parse().ok())
                .collect()
        };
        let binary = self.binary.clone();
        for pid in pids.into_iter().filter(|pid| runs(*pid, &binary)) {
            unsafe { libc::kill(pid, libc::SIGTERM) };
            if !gone(|| runs(pid, &binary), Duration::from_secs(5), 25) {
                unsafe { libc::kill(pid, libc::SIGKILL) };
                ensure!(
                    gone(|| runs(pid, &binary), Duration::from_secs(2), 25),
                    "Perception Fingerprint Fixture did not stop"
                );
            }
        }
        self.launched = false;
        Ok(())
    }

    /// Ask the unlisted fixture to quit through its own command file. It is never signalled.
    pub fn quit(&mut self) -> Result<()> {
        if !self.launched {
            return Ok(());
        }
        ensure!(
            self.pid > 1,
            "diagnostic fixture launch unconfirmed; no signal or quit command sent ({})",
            self.state.display()
        );
        ensure!(
            self.state()?["pid"].as_i64() == Some(i64::from(self.pid)),
            "diagnostic fixture PID changed; no quit command sent"
        );
        if alive(self.pid) {
            let temp = self.state.with_extension("json.cmd.tmp");
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?
                .write_all(b"quit")?;
            fs::rename(temp, self.command_path())?;
        }
        let pid = self.pid;
        ensure!(
            gone(|| alive(pid), Duration::from_secs(5), 50),
            "unlisted fixture did not exit after its quit command"
        );
        self.launched = false;
        Ok(())
    }
}
