//! The intervention lab: the batch fixture app, the separately compiled input helper, and one
//! probe server session.
use crate::{
    ax_app::checked,
    ax_fixture::{front, verify_focus},
    guest,
    mcp::Mcp,
};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{
    fs,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

const SUITE: &str = "rust-intervention";
pub(super) const BUNDLE_ID: &str = "dev.novnski.macos-computer-use.fixture.rust-intervention";

/// Whether `pid` is still running exactly this executable, read from the kernel.
fn runs(pid: i32, binary: &Path) -> bool {
    let mut buffer = [0u8; 4096];
    let length =
        unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    length > 0
        && buffer
            .get(..length as usize)
            .is_some_and(|path| path == binary.as_os_str().as_bytes())
}

pub(super) struct Lab {
    pub dir: PathBuf,
    pub pid: i32,
    private: PathBuf,
    state: PathBuf,
    binary: PathBuf,
    injector: PathBuf,
    server: Option<Mcp>,
    front: (String, u32),
}

impl Lab {
    /// Build the fixture and the helper, launch the fixture in the background, and connect.
    pub fn start(root: &Path) -> Result<Self> {
        guest::require_vm(SUITE)?;
        let dir = guest::artifact_dir(root, SUITE)?;
        let private = dir.join("private");
        fs::DirBuilder::new().mode(0o700).create(&private)?;
        fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
        let bundle = dir.join("Batch Fixture.app");
        fs::create_dir_all(bundle.join("Contents/MacOS"))?;
        let binary = bundle.join("Contents/MacOS/batch-fixture");
        let injector = dir.join("external-input");
        let compile = |arguments: &[&str], output: &Path| {
            checked(
                Command::new("/usr/bin/xcrun")
                    .current_dir(root)
                    .arg("swiftc")
                    .args(arguments)
                    .arg("-o")
                    .arg(output),
            )
        };
        compile(
            &[
                "-swift-version",
                "5",
                "-framework",
                "AppKit",
                "e2e/BatchFixture.swift",
            ],
            &binary,
        )?;
        // The input helper stays a separate program. The runner never posts input itself.
        compile(&["e2e/ExternalInput.swift"], &injector)?;
        fs::write(
            bundle.join("Contents/Info.plist"),
            format!(
                r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{BUNDLE_ID}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#
            ),
        )?;
        // Ad-hoc signing is the guest exception; the hypervisor was verified above.
        checked(
            Command::new("/usr/bin/codesign")
                .args(["--force", "--sign", "-", "--timestamp=none"])
                .arg(&bundle),
        )?;
        checked(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--strict"])
                .arg(&bundle),
        )?;
        let mut lab = Self {
            state: private.join("fixture.json"),
            binary: binary.canonicalize()?,
            injector,
            server: None,
            front: front()?,
            pid: 0,
            private,
            dir,
        };
        checked(
            Command::new("/usr/bin/open")
                .args(["-g", "-n"])
                .arg(&bundle)
                .arg("--args")
                .arg(&lab.state),
        )?;
        let end = Instant::now() + Duration::from_millis(15_000);
        while lab.pid == 0 {
            let reported = lab
                .state()
                .ok()
                .and_then(|state| state["pid"].as_i64())
                .and_then(|pid| i32::try_from(pid).ok())
                .filter(|pid| *pid > 1);
            match reported {
                Some(pid) => {
                    ensure!(
                        runs(pid, &lab.binary),
                        "the reported pid does not run this fixture"
                    );
                    lab.pid = pid;
                }
                None => {
                    ensure!(Instant::now() < end, "the fixture did not report its pid");
                    thread::sleep(Duration::from_millis(100));
                }
            }
        }
        let mut command = Command::new(root.join("dist/mcu-server"));
        command
            .current_dir(root)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
            .env(
                "MACOS_COMPUTER_USE_TRACE_FILE",
                lab.private.join("trace.jsonl"),
            )
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .env("MACOS_COMPUTER_USE_RUN_ID", "rust-intervention-e2e")
            .env("MACOS_COMPUTER_USE_SUITE", SUITE)
            .env(
                "MACOS_COMPUTER_USE_TASK_ID",
                "external-input-invalidates-observation",
            )
            .env("MACOS_COMPUTER_USE_EPISODE_ID", "single")
            .stderr(fs::File::create(lab.private.join("server.stderr"))?);
        let mut server = Mcp::spawn(&mut command)?;
        // Command retains its configured child-side sockets. Release them before the handshake
        // so an exited server produces EOF immediately.
        drop(command);
        server.set_request_timeout(Duration::from_secs(30))?;
        server.initialize("rust-intervention-e2e")?;
        lab.server = Some(server);
        Ok(lab)
    }

    /// One tool call. A protocol-level error is a failure; a tool refusal is returned.
    pub fn tool(&mut self, name: &str, arguments: Value) -> Result<Value> {
        self.server
            .as_mut()
            .context("the probe server is closed")?
            .tool(name, arguments)?
            .get("result")
            .cloned()
            .with_context(|| format!("{name} returned a protocol error"))
    }

    /// Have the separate helper process post its default control key to the fixture's pid.
    pub fn external_input(&self) -> Result<()> {
        checked(Command::new(&self.injector).arg(self.pid.to_string())).map(drop)
    }

    /// The fixture's own account of itself.
    pub fn state(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(&self.state)?)?)
    }

    pub fn focus_kept(&self) -> Result<()> {
        verify_focus(&self.front)
    }

    /// Every trace event the server wrote, and whether its stderr stayed empty.
    pub fn trace(&self) -> Result<Vec<Value>> {
        ensure!(
            fs::metadata(self.private.join("server.stderr"))?.len() == 0,
            "Rust server stderr was not quiet"
        );
        Ok(fs::read_to_string(self.private.join("trace.jsonl"))?
            .trim()
            .lines()
            .map(serde_json::from_str)
            .collect::<serde_json::Result<_>>()?)
    }

    /// Close the server, then end the fixture and observe it gone. Both failures are reported.
    pub fn close(&mut self) -> Result<()> {
        let server = self.server.take().map(|mut server| server.close());
        let fixture = self.stop_fixture();
        server.transpose().context("probe server")?;
        fixture
    }

    fn stop_fixture(&mut self) -> Result<()> {
        if self.pid <= 1 {
            return Ok(());
        }
        // Signalled only while the kernel still reports this run's executable for the pid.
        if runs(self.pid, &self.binary) {
            unsafe { libc::kill(self.pid, libc::SIGTERM) };
        }
        let end = Instant::now() + Duration::from_secs(5);
        while runs(self.pid, &self.binary) {
            ensure!(Instant::now() < end, "the fixture did not exit");
            thread::sleep(Duration::from_millis(100));
        }
        self.pid = 0;
        Ok(())
    }
}
impl Drop for Lab {
    fn drop(&mut self) {
        // Last resort after a panic or an early return. The server has its own guard.
        let _ = self.stop_fixture();
    }
}
