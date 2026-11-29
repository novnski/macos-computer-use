//! The public product path: a private socket directory, the receipt-checked `mcu` launcher and
//! instance-bound engine cleanup through the product's own lifecycle commands.
use crate::{
    ax_app::checked,
    mcp::{Mcp, SDK_REPLY_LIMIT},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{Read, Seek},
    os::unix::{ffi::OsStrExt, fs::OpenOptionsExt, process::ExitStatusExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

/// `sockaddr_un.sun_path` holds 104 bytes including its NUL.
const SOCKET_LIMIT: usize = 103;
const SETTINGS: &str = "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN";

fn unset(name: &str) -> bool {
    env::var_os(name).is_none()
}

/// A probe, a legacy fallback or another runtime cannot count as product acceptance.
pub(super) fn require_product_environment() -> Result<()> {
    ensure!(
        env::var("MACOS_COMPUTER_USE_E2E_RUNTIME").map_or_else(|_| true, |v| v == "rust"),
        "the native runner covers only the Rust product runtime"
    );
    ensure!(
        env::var("MACOS_COMPUTER_USE_MIGRATION_PROBE").as_deref() != Ok("1"),
        "Migration probes cannot count as Rust production acceptance"
    );
    ensure!(
        env::var_os("MACOS_COMPUTER_USE_LEGACY_SERVER").is_none_or(|v| v.is_empty()),
        "A legacy product fallback cannot count as Rust acceptance"
    );
    Ok(())
}

/// App rules are off by default. An interrupted consent run can leave them on in the test-only
/// settings domain, so every product suite starts by clearing that one key. Absence is normal.
pub(super) fn clear_test_app_rules() {
    let _ = Command::new("/usr/bin/defaults")
        .args(["delete", "dev.novnski.macos-computer-use.worker.e2e"])
        .arg("ConsentEnforced")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// An explicitly selected bundle wins over staging, as it did for the frozen suites.
pub(super) fn explicit_worker() -> Option<PathBuf> {
    env::var_os("MACOS_COMPUTER_USE_APP_PATH")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
}

/// The bundle's `mcu`, accepted only when its bytes equal the bundle's own build receipt.
fn launcher(app: &Path) -> Result<PathBuf> {
    let path = app.join("Contents/Resources/rust-build-manifest.json");
    let manifest: Value = serde_json::from_slice(&fs::read(&path).with_context(|| {
        format!(
            "Rust acceptance requires a signed Rust bundle: missing {}",
            path.display()
        )
    })?)?;
    ensure!(
        manifest["runtime"] == "rust"
            && manifest["buildId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
            && manifest["products"].is_array(),
        "Invalid Rust product manifest {}",
        path.display()
    );
    let binary = app.join("Contents/MacOS/mcu");
    let receipt = manifest["products"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["path"] == "Contents/MacOS/mcu"))
        .filter(|_| binary.is_file())
        .with_context(|| format!("Rust product mcu is missing from {}", app.display()))?["sha256"]
        .as_str()
        .filter(|hex| {
            hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
        .with_context(|| {
            format!(
                "Rust helper {} has no exact SHA256 receipt",
                binary.display()
            )
        })?
        .to_owned();
    let actual = checked(
        Command::new("/usr/bin/shasum")
            .args(["-a", "256"])
            .arg(&binary),
    )?;
    ensure!(
        actual.split_whitespace().next() == Some(receipt.as_str()),
        "Rust product {} differs from its build receipt",
        binary.display()
    );
    Ok(binary)
}

pub(super) struct Product {
    cli: PathBuf,
    cli_app: PathBuf,
    worker: PathBuf,
    directory: PathBuf,
    socket: PathBuf,
}

impl Product {
    /// `worker` is the bundle the caller's staging authority selected; nothing is copied or signed here.
    pub fn select(worker: &Path) -> Result<Self> {
        let worker = worker.canonicalize()?;
        launcher(&worker)?;
        let cli_app = match env::var_os("MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH") {
            Some(path) => PathBuf::from(path).canonicalize()?,
            None => worker.clone(),
        };
        let cli = launcher(&cli_app)?;
        for candidate in [env::temp_dir(), PathBuf::from("/tmp")] {
            let base = candidate.canonicalize()?;
            let longest = base.join("mcu-XXXXXX/gateway/ipc.sock.lock");
            if longest.as_os_str().as_bytes().len() > SOCKET_LIMIT {
                continue;
            }
            let directory = tempfile::Builder::new()
                .prefix("mcu-")
                .rand_bytes(6)
                .tempdir_in(base)?
                .keep();
            let socket = directory.join("w.sock");
            return Ok(Self {
                cli,
                cli_app,
                worker,
                directory,
                socket,
            });
        }
        bail!("No temporary directory leaves room for a {SOCKET_LIMIT}-byte Unix socket path")
    }

    /// The environment the frozen suites gave the product, for one control socket and its engine.
    fn environment(&self, command: &mut Command, control: &Path, engine: Option<&Path>) {
        if unset("MACOS_COMPUTER_USE_TOOL_PROFILE") {
            command.env("MACOS_COMPUTER_USE_TOOL_PROFILE", "full");
        }
        let grants = env::var("MACOS_COMPUTER_USE_E2E_TEST_GRANTS");
        if unset("MACOS_COMPUTER_USE_E2E_TEST_GRANTS") {
            command.env("MACOS_COMPUTER_USE_E2E_TEST_GRANTS", "1");
        }
        if unset("MACOS_COMPUTER_USE_ACTIVITY_DIR")
            && let Some(home) = env::home_dir()
        {
            command.env(
                "MACOS_COMPUTER_USE_ACTIVITY_DIR",
                home.join("Library/Application Support/macos-computer-use/test-worker/activity"),
            );
        }
        match engine {
            Some(path) => {
                command.env("MACOS_COMPUTER_USE_ENGINE_SOCKET", path);
            }
            None if env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
                .is_none_or(|v| v.is_empty()) =>
            {
                let mut path = control.as_os_str().to_owned();
                path.push(".engine");
                command.env("MACOS_COMPUTER_USE_ENGINE_SOCKET", path);
            }
            None => {}
        }
        if grants.as_deref().unwrap_or("1") == "1" {
            command.env("MACOS_COMPUTER_USE_PRIVATE_ENGINE", "1");
            if unset(SETTINGS) {
                command.env(SETTINGS, "dev.novnski.macos-computer-use.worker.e2e");
            }
        }
        command
            .env("MACOS_COMPUTER_USE_APP_PATH", &self.worker)
            .env("MACOS_COMPUTER_USE_E2E_PRODUCT_APP_PATH", &self.cli_app)
            .env("MACOS_COMPUTER_USE_SOCKET_PATH", control)
            .env("MACOS_COMPUTER_USE_E2E_RUNTIME", "rust")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "1")
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "0");
    }

    /// The public MCP server over stdio, with a daemon worker and structured results.
    pub fn connect(&self, root: &Path, dir: &Path, client: &str) -> Result<Mcp> {
        let mut command = Command::new(&self.cli);
        self.environment(&mut command, &self.socket, None);
        command
            .arg("mcp")
            .current_dir(root)
            .env("MACOS_COMPUTER_USE_WORKER_MODE", "daemon")
            .env("MACOS_COMPUTER_USE_STRUCTURED_CONTENT", "on")
            .stderr(fs::File::create(dir.join("server.stderr"))?);
        let mut peer = Mcp::spawn(&mut command)?;
        // Command retains the child-side sockets; release them so an exited server reads as EOF.
        drop(command);
        peer.set_request_timeout(Duration::from_secs(60))?;
        // Paired reads carry the window PNG; the frozen client accepted it up to this size.
        peer.set_reply_limit(SDK_REPLY_LIMIT)?;
        peer.initialize(client)?;
        Ok(peer)
    }

    /// One bounded lifecycle command. Returns the parsed reply and a receipt of the process.
    fn lifecycle(&self, engine: &Path, args: &[&str], limit: Duration) -> Result<(Value, Value)> {
        let control = engine.with_extension("");
        let (mut out, mut err) = (tempfile::tempfile()?, tempfile::tempfile()?);
        let mut command = Command::new(&self.cli);
        self.environment(&mut command, &control, Some(engine));
        let mut child = command
            .args(args)
            .args(["--json", "--no-launch"])
            .stdin(Stdio::null())
            .stdout(out.try_clone()?)
            .stderr(err.try_clone()?)
            .spawn()?;
        let end = Instant::now() + limit;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break Some(status);
            }
            if Instant::now() >= end {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            thread::sleep(Duration::from_millis(20));
        };
        let read = |file: &mut fs::File| -> Result<String> {
            let mut bytes = Vec::new();
            file.rewind()?;
            file.by_ref().take(32768).read_to_end(&mut bytes)?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        };
        let (stdout, stderr) = (read(&mut out)?, read(&mut err)?);
        let head = |text: &str| text.chars().take(4096).collect::<String>();
        let receipt = json!({
            "exit":status.and_then(|s| s.code()),
            "signal":status.and_then(|s| s.signal()),
            "error":status.is_none().then_some("timed out"),
            "stdout":head(&stdout),
            "stderr":head(&stderr),
        });
        Ok((
            serde_json::from_str(&stdout).unwrap_or(Value::Null),
            receipt,
        ))
    }

    fn observe_exit(&self, engine: &Path, owner: &Value, row: &mut Value) -> Result<()> {
        let end = Instant::now() + Duration::from_secs(3);
        loop {
            let (reply, receipt) = self.lifecycle(engine, &["status"], Duration::from_secs(1))?;
            let pid = i32::try_from(owner["pid"].as_i64().unwrap_or_default())?;
            let exited = unsafe { libc::kill(pid, 0) } != 0
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
            let absent = endpoint_absent(&reply, &receipt);
            row["readback"] = receipt;
            row["pidAbsent"] = json!(exited);
            if absent && exited {
                row["confirmation"] = json!("observed_exit");
                return Ok(());
            }
            if owner_of(&reply["data"]).is_some_and(|current| current != *owner) {
                row["reason"] = json!("A different engine owner was observed; left untouched");
                return Ok(());
            }
            if Instant::now() >= end {
                row["reason"] =
                    json!("Original PID exit and socket absence were not both confirmed");
                return Ok(());
            }
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// Stop one private engine by its observed instance; never signal it and never launch one.
    fn stop_engine(&self, engine: &Path, row: &mut Value) -> Result<()> {
        let end = Instant::now() + Duration::from_secs(5);
        loop {
            let (reply, receipt) = self.lifecycle(engine, &["status"], Duration::from_secs(5))?;
            let absent = endpoint_absent(&reply, &receipt);
            let healthy = receipt["exit"] == 0 && reply["ok"] == true;
            row["status"] = receipt;
            if absent {
                // An owner seen earlier must also be gone before its absence counts.
                return match row.get("owner").cloned() {
                    Some(owner) => self.observe_exit(engine, &owner, row),
                    None => {
                        row["confirmation"] = json!("endpoint_absent");
                        Ok(())
                    }
                };
            }
            let owner = owner_of(&reply["data"])
                .filter(|_| healthy)
                .context("Private engine lifecycle status failed or omitted its owner")?;
            row["owner"] = owner.clone();
            let status = &reply["data"];
            if status["busy"] != true
                && status["stopping"] != true
                && status["activeSessions"].as_f64().unwrap_or_default() == 0.0
            {
                let instance = owner["instanceId"].as_str().unwrap_or_default();
                let (stopped, receipt) = self.lifecycle(
                    engine,
                    &["stop", "--expected-instance", instance],
                    Duration::from_secs(10),
                )?;
                let confirmed = receipt["exit"] == 0
                    && stopped["ok"] == true
                    && stopped["data"]["stopped"] == true;
                row["stop"] = receipt;
                if confirmed {
                    row["confirmation"] = json!("stop_reply");
                    return Ok(());
                }
                return self.observe_exit(engine, &owner, row);
            }
            ensure!(
                Instant::now() < end,
                "Private engine remained busy while its disconnected clients drained"
            );
            thread::sleep(Duration::from_millis(100));
        }
    }

    /// End this run's daemon workers and engines, then remove the socket directory. An engine
    /// whose stop is not confirmed stays, with a receipt beside the other artifacts.
    pub fn cleanup(&self, root: &Path) -> Result<()> {
        let scope = format!("--daemon {}/", self.directory.display());
        for line in checked(Command::new("/bin/ps").args(["-axo", "pid=,command="]))?.lines() {
            let Some((pid, command)) = line.trim_start().split_once(char::is_whitespace) else {
                continue;
            };
            let worker = command.contains("/Contents/MacOS/macos-computer-use-worker ")
                || command.contains("/Contents/MacOS/mcu-server ");
            // The directory exists only for this run, so no other run's worker can match.
            if worker
                && command.contains(&scope)
                && let Ok(pid) = pid.parse::<i32>()
            {
                unsafe { libc::kill(pid, libc::SIGTERM) };
            }
        }
        let mut engines = Vec::new();
        for entry in fs::read_dir(&self.directory)? {
            let engine = entry?.path();
            if engine.extension().is_none_or(|e| e != "engine") {
                continue;
            }
            let mut row = json!({"socket":engine.display().to_string()});
            if let Err(error) = self.stop_engine(&engine, &mut row) {
                row["reason"] = json!(format!("{error:#}"));
            }
            engines.push(row);
        }
        let pending = engines
            .iter()
            .filter(|row| row.get("confirmation").is_none())
            .cloned()
            .collect::<Vec<_>>();
        if pending.is_empty() {
            fs::remove_dir_all(&self.directory)?;
            return Ok(());
        }
        let receipt = root
            .join("artifacts")
            .join(format!("socket-cleanup-{}.json", std::process::id()));
        let report = json!({
            "outcome":"failed",
            "cleanup":"private engine stop was not confirmed",
            "directory":self.directory.display().to_string(),
            "engines":engines,
            "pending":pending,
        });
        serde_json::to_writer_pretty(
            fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&receipt)?,
            &report,
        )?;
        bail!(
            "private engine stop was not confirmed; see {}",
            receipt.display()
        )
    }
}

fn owner_of(data: &Value) -> Option<Value> {
    let pid = data["pid"].as_i64().filter(|pid| *pid > 1)?;
    let instance = data["instanceId"].as_str().filter(|id| !id.is_empty())?;
    Some(json!({"pid":pid,"instanceId":instance}))
}

fn endpoint_absent(reply: &Value, receipt: &Value) -> bool {
    let message = reply["error"]["message"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase();
    receipt["exit"] == 2
        && reply["error"]["code"] == "engine_transport_failed"
        && (message.contains("no such file") || message.contains("connection refused"))
}
