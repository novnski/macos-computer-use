//! The AppKit Protocol Fixture and the Vision reader, compiled per run and owned by executable path.
use crate::ax_app::checked;
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs, io,
    os::unix::ffi::OsStrExt,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

pub(super) const BUNDLE: &str = "dev.novnski.macos-computer-use.fixture.protocol";
const PLIST: &str = r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.novnski.macos-computer-use.fixture.protocol</string><key>CFBundleName</key><string>Protocol Fixture</string><key>CFBundleExecutable</key><string>protocol-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>"#;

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

fn gone(pid: i32, binary: &Path, wait: Duration) -> bool {
    let end = Instant::now() + wait;
    while runs(pid, binary) {
        if Instant::now() >= end {
            return false;
        }
        thread::sleep(Duration::from_millis(25));
    }
    true
}

pub(super) struct Fixture {
    pub pid: i32,
    app: PathBuf,
    binary: PathBuf,
    state: PathBuf,
    launched: bool,
}

impl Fixture {
    /// The caller has already proved this is the test VM, the only place ad-hoc signing is allowed.
    pub fn stage(root: &Path, dir: &Path) -> Result<Self> {
        let app = dir.join("Protocol Fixture.app");
        let binary = app.join("Contents/MacOS/protocol-fixture");
        fs::create_dir_all(app.join("Contents/MacOS"))?;
        checked(
            Command::new("/usr/bin/xcrun")
                .current_dir(root)
                .args(["swiftc", "-swift-version", "5", "-framework", "AppKit"])
                .args(["e2e/ProtocolFixture.swift", "-o"])
                .arg(&binary),
        )?;
        fs::write(app.join("Contents/Info.plist"), PLIST)?;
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
            binary: binary.canonicalize()?,
            app,
            state: dir.join("private/fixture.json"),
            launched: false,
        })
    }

    /// LaunchServices starts the app behind the user's front application.
    pub fn open(&mut self) -> Result<()> {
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
            if let Some(pid) = self.state().ok().and_then(|s| s["pid"].as_i64()) {
                break i32::try_from(pid)?;
            }
            ensure!(
                Instant::now() < end,
                "Protocol Fixture did not report its pid"
            );
            thread::sleep(Duration::from_millis(100));
        };
        ensure!(
            runs(pid, &self.binary),
            "fixture PID {pid} does not own the launched binary"
        );
        self.pid = pid;
        Ok(())
    }

    /// The fixture's own record of its process and received actions.
    pub fn state(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(&self.state)?)?)
    }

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
        for pid in pids.into_iter().filter(|pid| runs(*pid, &self.binary)) {
            if unsafe { libc::kill(pid, libc::SIGTERM) } != 0
                && io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
            {
                bail!(io::Error::last_os_error());
            }
            if !gone(pid, &self.binary, Duration::from_secs(5)) {
                unsafe { libc::kill(pid, libc::SIGKILL) };
                ensure!(
                    gone(pid, &self.binary, Duration::from_secs(2)),
                    "Protocol Fixture did not stop"
                );
            }
        }
        self.launched = false;
        Ok(())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// Text that Vision reads from the saved pixels, independent of the server and of Accessibility.
pub(super) fn recognize(root: &Path, dir: &Path, png: &Path) -> Result<Value> {
    let reader = dir.join("image-text");
    checked(
        Command::new("/usr/bin/xcrun")
            .current_dir(root)
            .args(["swiftc", "e2e/ImageText.swift", "-O", "-o"])
            .arg(&reader),
    )?;
    serde_json::from_str(&checked(Command::new(&reader).arg(png))?)
        .context("image text reader did not print JSON")
}
