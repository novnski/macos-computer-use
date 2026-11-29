//! The desktop lab: one real app host on a private socket, the owned fixture app, and an
//! independently compiled window-inventory probe.
use super::support::{
    Aggregate, WAIT, checked, eventually, now_iso, object, sign_for_tests, swiftc, text, uuid_v4,
};
use crate::guest;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Write},
    net::Shutdown,
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        net::UnixStream,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Resolves the verified worker executable for a checkout. The driver owns the rules.
pub(super) type Worker = fn(&Path) -> Result<PathBuf>;

const BUNDLE_ID: &str = "dev.novnski.macos-computer-use.fixture.rust-desktop";
const REPLY_LIMIT: usize = 12_000_000;
const IDLE: Duration = Duration::from_millis(15_000);

/// Per-call transport options a case may set.
#[derive(Default)]
pub(super) struct Wire {
    pub input_wait_ms: u64,
    pub trace_id: Option<String>,
}

fn millis() -> Result<u128> {
    Ok(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())
}

/// Whether `pid` exists. Only "no such process" counts as gone.
fn gone(pid: i32) -> Result<bool> {
    if unsafe { libc::kill(pid, 0) } == 0 {
        return Ok(false);
    }
    let error = io::Error::last_os_error();
    ensure!(
        error.raw_os_error() == Some(libc::ESRCH),
        "cannot observe process {pid}: {error}"
    );
    Ok(true)
}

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

/// The directly spawned app process, leader of its own session and process group.
struct Host {
    child: Child,
    pid: i32,
    stop: PathBuf,
    stderr: PathBuf,
}
impl Host {
    fn errors(&self) -> String {
        let bytes = fs::read(&self.stderr).unwrap_or_default();
        String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(8000)..]).into_owned()
    }

    /// Stop through the stop file and require a clean exit. If the exit is not observed, only
    /// the owned process group is killed.
    fn stop(&mut self) -> Result<Value> {
        let mut asked = false;
        if self.child.try_wait()?.is_none() {
            fs::write(&self.stop, "stop\n")?;
            asked = true;
            let waited = eventually(
                "desktop engine exited",
                WAIT,
                || Ok(self.child.try_wait()?),
                Option::is_some,
            );
            if let Err(error) = waited {
                // Still the unreaped direct child, so its PID and group cannot have been reused.
                if self.child.try_wait()?.is_none() {
                    unsafe { libc::kill(-self.pid, libc::SIGKILL) };
                }
                eventually(
                    "owned desktop host reaped",
                    WAIT,
                    || Ok(self.child.try_wait()?),
                    Option::is_some,
                )?;
                return Err(error.context(format!("engine stderr: {}", self.errors())));
            }
        }
        let status = self
            .child
            .try_wait()?
            .context("desktop engine exit was not observed")?;
        ensure!(
            status.code() == Some(0),
            "desktop engine exit: {status}: {}",
            self.errors()
        );
        Ok(json!({"pid": self.pid, "exitCode": status.code(), "stopFileWritten": asked}))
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
        unsafe { libc::kill(-self.pid, libc::SIGKILL) };
        let _ = self.child.wait();
    }
}

pub(super) struct Lab {
    pub artifact: PathBuf,
    pub private: PathBuf,
    pub bundle: PathBuf,
    binary: PathBuf,
    state: PathBuf,
    probe: PathBuf,
    socket: PathBuf,
    host: Host,
    fixture: Option<i32>,
    receipts: Mutex<Vec<Value>>,
}

/// Verify the guest, build and sign the fixture and the probe, then start the app host.
pub(super) fn setup(root: &Path, run: &str, select_worker: Worker) -> Result<Lab> {
    guest::require_vm(run)?;
    fs::create_dir_all(root.join("artifacts"))?;
    let artifact = root.join(format!("artifacts/{run}-{}", millis()?));
    let private = artifact.join("private");
    // Created, never adopted: an existing directory of this name belongs to another run.
    fs::DirBuilder::new().mode(0o700).create(&artifact)?;
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
    let socket = private.join("engine.sock");
    ensure!(
        socket.as_os_str().len() <= 103,
        "engine socket path is too long for macOS: {}",
        socket.display()
    );
    let ready = private.join("ready");
    let stop = private.join("stop");
    let state = private.join("fixture.json");
    let bundle = artifact.join("Rust Desktop Fixture.app");
    let binary = bundle.join("Contents/MacOS/rust-desktop-fixture");
    let probe = private.join("desktop-probe");
    fs::create_dir_all(bundle.join("Contents/MacOS"))?;
    fs::create_dir_all(bundle.join("Contents/Resources"))?;
    fs::write(
        bundle.join("Contents/Resources/state-path.txt"),
        state.to_str().context("fixture state path is not UTF-8")?,
    )?;
    fs::write(
        bundle.join("Contents/Info.plist"),
        format!(
            r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{BUNDLE_ID}</string><key>CFBundleName</key><string>Rust Desktop Fixture</string><key>CFBundleExecutable</key><string>rust-desktop-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#
        ),
    )?;
    // The probe is the Agent Desk fixture source compiled as a command-line main.
    let probe_main = private.join("main.swift");
    fs::copy(root.join("e2e/AgentDeskFixture.swift"), &probe_main)?;
    swiftc(root, &[Path::new("e2e/RustDesktopFixture.swift")], &binary)?;
    swiftc(
        root,
        &[&probe_main, Path::new("e2e/AgentDeskGeometry.swift")],
        &probe,
    )?;
    sign_for_tests(&bundle)?;
    sign_for_tests(&probe)?;

    for stale in [&ready, &stop] {
        match fs::remove_file(stale) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    // The private engine is refused unless its socket parent is this user's own real,
    // owner-only directory.
    let metadata = fs::metadata(&private)?;
    ensure!(
        metadata.is_dir()
            && metadata.uid() == unsafe { libc::getuid() }
            && private.canonicalize()? == private
            && metadata.permissions().mode() & 0o077 == 0,
        "private engine socket requires an owned, owner-only real directory"
    );
    let stderr = private.join("engine-stderr.txt");
    let mut command = Command::new(select_worker(root)?);
    command
        .arg("--engine-host")
        .current_dir(root)
        .env("MACOS_COMPUTER_USE_RUST_APP_PREVIEW", "1")
        .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &socket)
        .env("MACOS_COMPUTER_USE_READY_FILE", &ready)
        .env("MACOS_COMPUTER_USE_STOP_FILE", &stop)
        .env(
            "MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE",
            private.join("operator.json"),
        )
        .env(
            "MACOS_COMPUTER_USE_DESKTOP_STATE_DIR",
            private.join("desktop-state"),
        )
        .env(
            "MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE",
            private.join("foreground-policy.json"),
        )
        .env("MACOS_COMPUTER_USE_TRACE_FILE", private.join("trace.jsonl"))
        .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
        .env(
            "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN",
            env::var_os("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN")
                .unwrap_or_else(|| "dev.novnski.macos-computer-use.worker.e2e".into()),
        )
        .env("MACOS_COMPUTER_USE_PRIVATE_ENGINE", "1")
        .env("MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE", "engine-host")
        .env("MACOS_COMPUTER_USE_E2E_TEST_GRANTS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(fs::File::create(&stderr)?);
    // A new session makes the app the leader of a process group that holds only its own
    // descendants. setsid is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn().context("start the app engine host")?;
    let mut host = Host {
        pid: i32::try_from(child.id())?,
        child,
        stop,
        stderr,
    };
    eventually(
        "desktop engine ready",
        WAIT,
        || {
            if let Some(status) = host.child.try_wait()? {
                bail!("desktop engine exited: {status}: {}", host.errors());
            }
            Ok(ready.exists() && socket.exists())
        },
        |ready| *ready,
    )?;
    Ok(Lab {
        artifact,
        private,
        bundle,
        binary,
        state,
        probe,
        socket,
        host,
        fixture: None,
        receipts: Mutex::new(Vec::new()),
    })
}

impl Lab {
    /// One request on its own connection: one frame out, one bounded line back. Never retried.
    /// `request` is JSON text whose member order is sent as written.
    pub fn call(&self, request: &str, session: &str, wire: &Wire) -> Result<Value> {
        let trace_id = wire.trace_id.clone().unwrap_or_else(uuid_v4);
        let frame = format!(
            "{}\n",
            object(&[
                ("op", text("call")),
                ("id", text(&uuid_v4())),
                (
                    "trace",
                    object(&[("traceId", text(&trace_id)), ("spanId", text(&uuid_v4())),]),
                ),
                ("timeout_ms", "12000".into()),
                ("input_wait_ms", wire.input_wait_ms.to_string()),
                ("session_id", text(session)),
                ("request", request.to_owned()),
            ])
        );
        let reply = self.exchange(&frame);
        let mut receipt = json!({
            "request": serde_json::from_str::<Value>(request)?,
            "session": session,
            "traceId": trace_id,
            "observedAt": now_iso(),
        });
        match &reply {
            Ok(reply) => receipt["reply"] = reply.clone(),
            Err(error) => receipt["error"] = json!(format!("{error:#}")),
        }
        self.receipts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(receipt);
        reply
    }

    fn exchange(&self, frame: &str) -> Result<Value> {
        let mut connection = UnixStream::connect(&self.socket)?;
        connection.set_write_timeout(Some(IDLE))?;
        connection.set_read_timeout(Some(IDLE))?;
        connection.write_all(frame.as_bytes())?;
        let mut response = Vec::new();
        let mut chunk = [0u8; 65_536];
        let end = loop {
            match connection.read(&mut chunk) {
                Ok(0) => bail!("engine closed the connection before a complete reply"),
                Ok(read) => response.extend_from_slice(&chunk[..read]),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    bail!("desktop call timed out; do not replay")
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error.into()),
            }
            ensure!(
                response.len() <= REPLY_LIMIT,
                "desktop reply exceeded bound"
            );
            if let Some(end) = response.iter().position(|byte| *byte == b'\n') {
                break end;
            }
        };
        let _ = connection.shutdown(Shutdown::Write);
        Ok(serde_json::from_slice(&response[..end])?)
    }

    /// The fixture's own account of itself, written atomically every 50 ms.
    pub fn read_state(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&fs::read(&self.state)?)?)
    }

    /// The window inventory as CoreGraphics reports it to a separate process.
    pub fn probe(&self) -> Result<Value> {
        let printed = checked(
            Command::new(&self.probe).arg("--probe"),
            Duration::from_secs(10),
            4_000_000,
        )?;
        Ok(serde_json::from_str(&printed)?)
    }

    pub fn trace(&self) -> PathBuf {
        self.private.join("trace.jsonl")
    }

    /// Launch through LaunchServices in the background and wait for its first window.
    pub fn launch_fixture(&mut self) -> Result<Value> {
        checked(
            Command::new("/usr/bin/open")
                .args(["-g", "-n"])
                .arg(&self.bundle),
            Duration::from_secs(30),
            1 << 20,
        )?;
        let state = eventually(
            "desktop fixture window ready",
            WAIT,
            || {
                Ok(if self.state.exists() {
                    Some(self.read_state()?)
                } else {
                    None
                })
            },
            |state| {
                state
                    .as_ref()
                    .and_then(|state| state["windows"].as_array())
                    .is_some_and(|windows| !windows.is_empty())
            },
        )?
        .context("desktop fixture window ready")?;
        let pid = state["pid"]
            .as_i64()
            .and_then(|pid| i32::try_from(pid).ok())
            .filter(|pid| *pid > 1)
            .context("fixture reported no pid")?;
        self.fixture = Some(pid);
        Ok(state)
    }

    /// Ask the owned fixture to quit, observe its pid gone, and set its last state aside.
    pub fn retire_fixture(&mut self) -> Result<Value> {
        let pid = self.fixture.context("owned fixture is running")?;
        let state = self.read_state()?;
        ensure!(
            state["pid"].as_i64() == Some(i64::from(pid)),
            "fixture state names another process"
        );
        ensure!(
            state["executable"].as_str() == self.binary.to_str(),
            "fixture state names another executable"
        );
        let command = self.command_path();
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&command)?
            .write_all(b"quit")?;
        eventually("owned fixture retired", WAIT, || gone(pid), |gone| *gone)?;
        self.fixture = None;
        let path = self
            .private
            .join(format!("retired-fixture-{pid}-{}.json", millis()?));
        fs::rename(&self.state, &path)?;
        Ok(json!({"state": state, "path": path}))
    }

    fn command_path(&self) -> PathBuf {
        let mut path = self.state.clone().into_os_string();
        path.push(".cmd");
        PathBuf::from(path)
    }

    /// Hand the fixture one command and wait until its state shows it applied.
    pub fn command(&self, value: &str) -> Result<Value> {
        let path = self.command_path();
        fs::write(&path, value)?;
        eventually(
            &format!("fixture applied {value}"),
            WAIT,
            || self.read_state(),
            |state| state["command"] == value && !path.exists(),
        )
    }

    /// Stop the host, retire the fixture, save every call receipt, and report all failures.
    pub fn close(&mut self) -> Result<Value> {
        let mut failures = Vec::new();
        let host = self.host.stop();
        if let Err(error) = &host {
            failures.push(format!("{error:#}"));
        }
        let mut fixture = Value::Null;
        if let Some(pid) = self.fixture {
            let _ = fs::write(self.command_path(), "quit");
            let mut signalled = false;
            let quit = eventually("fixture quit on command", WAIT, || gone(pid), |gone| *gone);
            // A fixture that ignored its command is signalled only while the kernel still
            // reports this run's executable for that pid.
            if quit.is_err() && runs(pid, &self.binary) {
                signalled = unsafe { libc::kill(pid, libc::SIGTERM) } == 0;
            }
            match eventually(
                "owned desktop fixture exited",
                WAIT,
                || gone(pid),
                |gone| *gone,
            ) {
                Ok(_) => self.fixture = None,
                Err(error) => failures.push(format!("{error:#}")),
            }
            fixture = json!({"pid": pid, "quitOnCommand": quit.is_ok(), "signalled": signalled});
        }
        let receipts = self
            .receipts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        if let Err(error) = fs::write(
            self.private.join("receipts.json"),
            serde_json::to_string_pretty(&receipts)?,
        ) {
            failures.push(format!("receipts: {error}"));
        }
        if !failures.is_empty() {
            return Err(Aggregate::of("desktop cleanup failed", failures));
        }
        Ok(json!({"host": host?, "fixture": fixture, "socketRemoved": !self.socket.exists()}))
    }
}
impl Drop for Lab {
    fn drop(&mut self) {
        // Last resort after a panic or an early return: never leave the owned fixture behind.
        if let Some(pid) = self.fixture
            && runs(pid, &self.binary)
        {
            unsafe { libc::kill(pid, libc::SIGTERM) };
        }
    }
}
