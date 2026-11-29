//! One real app host on a private engine socket, its bounded socket client and its cleanup.
use super::{
    cleanup::FixtureCleanup,
    host::Host,
    sockets::SocketDirectory,
    support::{Aggregate, eventually, now_iso, sign_for_tests, swiftc, uuid_v4},
};
use crate::guest;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt, PermissionsExt},
        net::UnixStream,
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// The shared lifecycle harness names its runs after the system suite. The cleanup helper
/// recognizes only that prefix, so this runner keeps it.
const HARNESS: &str = "rust-system-lifecycle";
const HARNESS_SCENARIOS: u32 = 24;
const BUNDLE_ID: &str = "dev.novnski.macos-computer-use.fixture.rust-system-lifecycle";
const CALL_TIMEOUT_MS: u64 = 10_000;
const REPLY_LIMIT: usize = 2_000_000;

fn pretty(path: &Path, value: &Value) -> Result<()> {
    Ok(fs::write(path, serde_json::to_string_pretty(value)?)?)
}

/// A JSON object whose members keep the order given, as the frozen client sent them.
fn ordered(members: &[(&str, Value)]) -> String {
    let body: Vec<String> = members
        .iter()
        .map(|(key, value)| format!("{}:{value}", Value::from(*key)))
        .collect();
    format!("{{{}}}", body.join(","))
}

/// Resolves the verified worker executable for a checkout. The driver owns the rules.
pub(super) type Worker = fn(&Path) -> Result<PathBuf>;

pub(super) struct Lab {
    pub root: PathBuf,
    pub artifact: PathBuf,
    pub private: PathBuf,
    pub socket: PathBuf,
    // The host is declared before its socket directory so it is stopped first on any exit.
    host: Host,
    sockets: SocketDirectory,
    cleanup: FixtureCleanup,
    receipts: Vec<Value>,
}

/// Verify the guest, recover earlier runs, prove fixture cleanup, then start the real app host.
pub(super) fn setup(root: &Path, select_worker: Worker) -> Result<Lab> {
    guest::require_vm("rust-engine-lifecycle")?;
    let ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    fs::create_dir_all(root.join("artifacts"))?;
    let artifact = root.join(format!("artifacts/{HARNESS}-{ms}"));
    let private = artifact.join("private");
    // Created, never adopted: an existing directory of this name belongs to another run.
    fs::DirBuilder::new().mode(0o700).create(&artifact)?;
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
    let mut cleanup = None;
    let started = FixtureCleanup::start(root, &artifact).and_then(|session| {
        let session = cleanup.insert(session);
        start_host(root, &artifact, &private, session, select_worker)
    });
    let error = match (started, cleanup.take()) {
        (Ok((socket, host, sockets)), Some(cleanup)) => {
            return Ok(Lab {
                root: root.to_owned(),
                artifact,
                private,
                socket,
                host,
                sockets,
                cleanup,
                receipts: Vec::new(),
            });
        }
        (Ok(_), None) => anyhow!("fixture cleanup session was lost during setup"),
        (Err(error), session) => {
            cleanup = session;
            error
        }
    };
    // LaunchServices may have started the probe before returning an error. Recover only this
    // run's preflighted executable scope, even without its receipt.
    let cleanup_error = cleanup
        .as_mut()
        .and_then(|session| session.run("setup-failure", None).err());
    let causes = error
        .downcast_ref::<Aggregate>()
        .map(|aggregate| aggregate.causes.clone())
        .unwrap_or_default();
    pretty(
        &artifact.join("summary.json"),
        &json!({
            "suite": HARNESS,
            "phase": "setup",
            "ok": false,
            "count": 0,
            "expected": HARNESS_SCENARIOS,
            "error": format!("{error:#}"),
            "cleanupError": cleanup_error.map(|failure| format!("{failure:#}")),
            "cleanupEvidence": "private/fixture-cleanup.json",
            "causes": causes,
        }),
    )?;
    Err(error)
}

fn start_host(
    root: &Path,
    artifact: &Path,
    private: &Path,
    cleanup: &mut FixtureCleanup,
    select_worker: Worker,
) -> Result<(PathBuf, Host, SocketDirectory)> {
    let bundle = artifact.join("Rust System Lifecycle Fixture.app");
    let binary = bundle.join("Contents/MacOS/rust-system-lifecycle-fixture");
    let fixture_state = private.join("fixture.json");
    let sockets = SocketDirectory::create(root)?;
    let socket = sockets.socket("engine.sock")?;
    let ready = private.join("ready");
    let stop = private.join("stop");
    let ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    let settings_domain = format!(
        "dev.novnski.macos-computer-use.lifecycle.{}.{ms}",
        std::process::id()
    );
    fs::create_dir_all(bundle.join("Contents/MacOS"))?;
    fs::create_dir_all(bundle.join("Contents/Resources"))?;
    fs::write(
        bundle.join("Contents/Resources/state-path.txt"),
        fixture_state
            .to_str()
            .context("fixture state path is not UTF-8")?,
    )?;
    fs::write(
        bundle.join("Contents/Info.plist"),
        format!(
            r#"<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{BUNDLE_ID}</string><key>CFBundleName</key><string>Rust System Lifecycle Fixture</string><key>CFBundleExecutable</key><string>rust-system-lifecycle-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>"#
        ),
    )?;
    swiftc(
        root,
        &[
            "-swift-version",
            "5",
            "-framework",
            "AppKit",
            "e2e/RustSystemLifecycleFixture.swift",
        ],
        &binary,
        None,
    )?;
    sign_for_tests(&bundle)?;
    cleanup.probe(&bundle, &fixture_state)?;
    let injector = private.join("external-input");
    swiftc(root, &["e2e/ExternalInput.swift"], &injector, None)?;
    sign_for_tests(&injector)?;

    // The private engine is refused unless its socket parent is this user's own real,
    // owner-only directory.
    let parent = socket.parent().context("engine socket has no parent")?;
    let metadata = fs::metadata(parent)?;
    ensure!(
        socket.is_absolute()
            && metadata.is_dir()
            && metadata.uid() == unsafe { libc::getuid() }
            && parent.canonicalize()? == parent
            && metadata.permissions().mode() & 0o077 == 0,
        "Explicit private engine socket requires an owned, owner-only real directory"
    );
    let stderr = private.join("engine-host.stderr");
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
        .env("MACOS_COMPUTER_USE_TRACE_FILE", private.join("trace.jsonl"))
        .env(
            "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN",
            settings_domain,
        )
        .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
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
    let mut host = Host::adopt(child, stop, stderr)?;
    let readiness = eventually(
        "engine host ready",
        || {
            if let Some(status) = host.exited()? {
                bail!(
                    "engine exited before readiness: {status}: {}",
                    host.errors()
                );
            }
            Ok(socket.exists() && ready.exists())
        },
        |ready| *ready,
    );
    if let Err(error) = readiness {
        if let Err(cleanup_error) = host.stop() {
            return Err(Aggregate::of(
                "engine setup and cleanup failed",
                &[&error, &cleanup_error],
            ));
        }
        return Err(error);
    }
    Ok((socket, host, sockets))
}

impl Lab {
    /// One request on its own connection: one frame out, one bounded line back. Never retried.
    pub fn call(&mut self, request: &[(&str, Value)], session: &str) -> Result<Value> {
        let id = uuid_v4();
        let request_text = ordered(request);
        let requested_at = now_iso();
        let frame = format!(
            "{{\"op\":\"call\",\"id\":{},\"trace\":{},\"timeout_ms\":{CALL_TIMEOUT_MS},\"session_id\":{},\"request\":{request_text}}}\n",
            json!(id),
            ordered(&[("traceId", json!(uuid_v4())), ("spanId", json!(uuid_v4())),]),
            json!(session),
        );
        let reply = self.exchange(&frame);
        let mut receipt = json!({
            "id": id,
            "request": serde_json::from_str::<Value>(&request_text)?,
            "session": session,
            "timeoutMs": CALL_TIMEOUT_MS,
            "requestedAt": requested_at,
            "cancelledAt": null,
            "observedAt": now_iso(),
        });
        match &reply {
            Ok(reply) => receipt["reply"] = reply.clone(),
            Err(error) => receipt["error"] = json!(format!("{error:#}")),
        }
        self.receipts.push(receipt);
        reply
    }

    fn exchange(&self, frame: &str) -> Result<Value> {
        let deadline = Instant::now() + Duration::from_millis(CALL_TIMEOUT_MS + 2_000);
        let mut connection = UnixStream::connect(&self.socket)?;
        connection.set_write_timeout(Some(Duration::from_millis(CALL_TIMEOUT_MS + 2_000)))?;
        connection.write_all(frame.as_bytes())?;
        let mut response = Vec::new();
        let mut chunk = [0u8; 65_536];
        let end = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            ensure!(!remaining.is_zero(), "bounded engine call timed out");
            connection.set_read_timeout(Some(remaining))?;
            match connection.read(&mut chunk) {
                Ok(0) => bail!("engine closed the connection before a complete reply"),
                Ok(read) => response.extend_from_slice(&chunk[..read]),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    bail!("bounded engine call timed out")
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error.into()),
            }
            ensure!(
                response.len() <= REPLY_LIMIT,
                "engine reply exceeded E2E bound"
            );
            if let Some(end) = response.iter().position(|byte| *byte == b'\n') {
                break end;
            }
        };
        let _ = connection.shutdown(Shutdown::Write);
        Ok(serde_json::from_slice(&response[..end])?)
    }

    /// Stop the host, sweep this run's fixtures, save every call receipt, and report all
    /// failures together.
    pub fn close(&mut self) -> Result<Value> {
        let host = self.host.stop();
        let sweep = self.cleanup.run("close-current-run", None);
        let saved = pretty(
            &self.private.join("receipts.json"),
            &Value::Array(self.receipts.clone()),
        );
        let failures: Vec<&anyhow::Error> = [
            host.as_ref().err(),
            sweep.as_ref().err(),
            saved.as_ref().err(),
        ]
        .into_iter()
        .flatten()
        .collect();
        if !failures.is_empty() {
            return Err(Aggregate::of("lifecycle cleanup failed", &failures));
        }
        Ok(json!({"host": host?, "fixtureSweep": sweep?}))
    }

    /// End-of-run removal of the private socket directory, after the host is gone.
    pub fn release_sockets(&mut self) -> Value {
        self.sockets.cleanup()
    }
}
