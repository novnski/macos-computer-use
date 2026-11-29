//! The frozen Swift drag fixture, staged as its own app and read back through its state file.
use super::eventually;
use crate::ax_app::checked;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{
    fs,
    io::Write,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

pub(super) const BUNDLE: &str = "dev.novnski.macos-computer-use.fixture.drag-slider";
const NAME: &str = "Rust Drag Slider Fixture";
const EXECUTABLE: &str = "rust-drag-slider-fixture";

fn owns(pid: i32, binary: &Path) -> bool {
    if pid <= 1 {
        return false;
    }
    let mut buf = [0u8; 4096];
    // libproc names the executable of this exact PID before any signal is sent.
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    n > 0
        && buf
            .get(..n as usize)
            .is_some_and(|b| binary.as_os_str().as_bytes() == b.strip_suffix(&[0]).unwrap_or(b))
}

pub(super) struct Fixture {
    pub pid: i32,
    app: PathBuf,
    binary: PathBuf,
    state: PathBuf,
    launched: bool,
}
impl Fixture {
    /// Compile and sign the fixture. Nothing is launched yet.
    pub fn stage(root: &Path, dir: &Path) -> Result<Self> {
        let app = dir.join(format!("{NAME}.app"));
        let mac = app.join("Contents/MacOS");
        fs::create_dir_all(&mac)?;
        let binary = mac.join(EXECUTABLE);
        checked(
            Command::new("/usr/bin/xcrun")
                .current_dir(root)
                .args(["swiftc", "-swift-version", "5", "-framework", "AppKit"])
                .arg("e2e/RustDragFixture.swift")
                .arg("-o")
                .arg(&binary),
        )?;
        fs::write(
            app.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{BUNDLE}</string><key>CFBundleName</key><string>{NAME}</string><key>CFBundleExecutable</key><string>{EXECUTABLE}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#
            ),
        )?;
        // Ad-hoc signing is the guest-only exception; the caller already proved the hypervisor.
        checked(
            Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-", "--timestamp=none"])
                .arg(&app),
        )?;
        checked(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--strict"])
                .arg(&app),
        )?;
        Ok(Self {
            pid: 0,
            app,
            binary: binary.canonicalize()?,
            state: dir.join("private/fixture.json"),
            launched: false,
        })
    }

    /// LaunchServices starts the app without activating it. The app reports its own PID.
    pub fn open(&mut self) -> Result<()> {
        self.launched = true;
        checked(
            Command::new("/usr/bin/open")
                .args(["-g", "-n"])
                .arg(&self.app)
                .arg("--args")
                .arg(&self.state),
        )?;
        let pid = eventually("fixture launch", 15_000, || {
            // The file appears by rename, so an unreadable state only means "not yet".
            Ok(self
                .read()
                .ok()
                .and_then(|s| s["pid"].as_i64())
                .filter(|p| *p > 1))
        })?;
        let pid = i32::try_from(pid)?;
        ensure!(
            owns(pid, &self.binary),
            "fixture PID does not own the launched binary"
        );
        self.pid = pid;
        Ok(())
    }

    pub fn read(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(&self.state)?)?)
    }

    pub fn wait(&self, label: &str, accept: impl Fn(&Value) -> bool) -> Result<Value> {
        eventually(label, 10_000, || {
            let state = self.read()?;
            Ok(accept(&state).then_some(state))
        })
    }

    /// The fixture consumes the command as soon as the path appears, so publish it whole.
    pub fn command(&self, value: &str) -> Result<()> {
        let path = self.state.with_extension("json.cmd");
        let mut file =
            tempfile::NamedTempFile::new_in(path.parent().context("missing fixture directory")?)?;
        file.write_all(value.as_bytes())?;
        file.persist(path)?;
        Ok(())
    }

    pub fn stop(&mut self) -> Result<()> {
        if !std::mem::take(&mut self.launched) {
            return Ok(());
        }
        // A launch that never reported its PID is still found by its per-run executable.
        let pids = if self.pid > 1 {
            vec![self.pid]
        } else {
            checked(Command::new("/bin/ps").args(["-axo", "pid="]))?
                .split_whitespace()
                .filter_map(|s| s.parse().ok())
                .collect()
        };
        for pid in pids {
            if !owns(pid, &self.binary) {
                continue;
            }
            unsafe { libc::kill(pid, libc::SIGTERM) };
            let end = Instant::now() + Duration::from_secs(5);
            while owns(pid, &self.binary) && Instant::now() < end {
                thread::sleep(Duration::from_millis(25));
            }
            if owns(pid, &self.binary) {
                unsafe { libc::kill(pid, libc::SIGKILL) };
                let end = Instant::now() + Duration::from_secs(2);
                while owns(pid, &self.binary) {
                    ensure!(Instant::now() < end, "fixture did not stop");
                    thread::sleep(Duration::from_millis(25));
                }
            }
        }
        Ok(())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// How many fixture events of one kind the state holds.
pub(super) fn count(state: &Value, kind: &str) -> usize {
    events(state).filter(|e| e["kind"] == kind).count()
}

pub(super) fn events(state: &Value) -> impl Iterator<Item = &Value> {
    state["events"].as_array().into_iter().flatten()
}
