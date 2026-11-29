//! A real app host owns the foreground policy. Observe it over two separate MCP sessions.
use crate::{
    ax_fixture::{front, refusal, span, success, verify_focus},
    guest,
    mcp::Mcp,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const SUITE: &str = "rust-foreground-policy";
const STATUS: &str = "mcu_rust_operator_status";

fn until<T>(label: &str, mut read: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(v) = read()? {
            return Ok(v);
        }
        ensure!(Instant::now() < end, "timed out waiting for {label}");
        thread::sleep(Duration::from_millis(20));
    }
}
struct Host(Child);
impl Drop for Host {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn session(
    root: &Path,
    dir: &Path,
    app: &Path,
    turn: &str,
    scenario: impl FnOnce(&mut Mcp) -> Result<()>,
) -> Result<()> {
    let socket = dir.join("engine.sock");
    let ready = dir.join(format!("ready-{turn}"));
    let stop = dir.join(format!("stop-{turn}"));
    let host_err = dir.join(format!("host-{turn}.stderr"));
    let client_err = dir.join(format!("server-{turn}.stderr"));
    let mut host = Host(
        Command::new(app)
            .arg("--engine-host")
            .current_dir(root)
            .env("MACOS_COMPUTER_USE_PRIVATE_ENGINE", "1")
            .env("MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE", "engine-host")
            .env("MACOS_COMPUTER_USE_E2E_TEST_GRANTS", "1")
            .env("MACOS_COMPUTER_USE_RUST_APP_PREVIEW", "1")
            .env(
                "MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN",
                env::var_os("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN")
                    .unwrap_or_else(|| "dev.novnski.macos-computer-use.worker.e2e".into()),
            )
            .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &socket)
            .env("MACOS_COMPUTER_USE_READY_FILE", &ready)
            .env("MACOS_COMPUTER_USE_STOP_FILE", &stop)
            .env(
                "MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE",
                dir.join("operator-command.json"),
            )
            .env(
                "MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE",
                dir.join("foreground-policy.json"),
            )
            .env("MACOS_COMPUTER_USE_TRACE_FILE", dir.join("app-trace.jsonl"))
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .env("MACOS_COMPUTER_USE_RUN_ID", "rust-foreground-policy-e2e")
            .env("MACOS_COMPUTER_USE_SUITE", SUITE)
            .env("MACOS_COMPUTER_USE_TASK_ID", "persistent-foreground-policy")
            .env("MACOS_COMPUTER_USE_EPISODE_ID", "single")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(fs::File::create(&host_err)?)
            .spawn()?,
    );
    until("foreground host readiness", || {
        ensure!(
            host.0.try_wait()?.is_none(),
            "host exited before readiness; see {}",
            host_err.display()
        );
        Ok((ready.try_exists()? && socket.try_exists()?).then_some(()))
    })?;
    let id = format!("foreground-session-{turn}");
    let mut client = Mcp::spawn(
        Command::new(root.join("dist/mcu-server"))
            .current_dir(root)
            .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
            .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
            .env("MACOS_COMPUTER_USE_ENGINE_SOCKET", &socket)
            .env("MACOS_COMPUTER_USE_ENGINE_SESSION_ID", &id)
            .env(
                "MACOS_COMPUTER_USE_TRACE_FILE",
                dir.join(format!("{id}-trace.jsonl")),
            )
            .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
            .stderr(fs::File::create(&client_err)?),
    )?;
    client.set_request_timeout(Duration::from_secs(30))?;
    client.initialize(&id)?;
    scenario(&mut client)?;
    client.close()?;
    fs::write(stop, b"stop\n")?;
    let exit = until("foreground host shutdown", || Ok(host.0.try_wait()?))?;
    ensure!(
        exit.success() && !socket.try_exists()?,
        "host shutdown failed or socket remained: {exit}"
    );
    ensure!(
        fs::metadata(host_err)?.len() == 0 && fs::metadata(client_err)?.len() == 0,
        "foreground host or server wrote stderr"
    );
    Ok(())
}

fn tool(client: &mut Mcp, args: Value) -> Result<Value> {
    client
        .tool(STATUS, args)?
        .get("result")
        .cloned()
        .context("foreground status protocol error")
}
fn status(client: &mut Mcp) -> Result<Value> {
    success(&tool(client, json!({}))?)?
        .get("foregroundPolicy")
        .cloned()
        .context("missing foreground policy")
}
fn authorize(client: &mut Mcp) -> Result<Value> {
    tool(
        client,
        json!({"foreground_operation":"foreground policy E2E"}),
    )
}
fn set_mode(dir: &Path, client: &mut Mcp, mode: &str, idle: u32) -> Result<Value> {
    let temp = dir.join("operator-command.json.tmp");
    let command = dir.join("operator-command.json");
    let mut data = serde_json::to_vec(
        &json!({"action":"set_foreground_policy","mode":mode,"idle_seconds":idle}),
    )?;
    data.push(b'\n');
    fs::write(&temp, data)?;
    fs::rename(temp, &command)?;
    until("operator command ingestion", || {
        Ok((!command.try_exists()?).then_some(()))
    })?;
    until(mode, || {
        let policy = status(client)?;
        Ok((policy["mode"] == mode).then_some(policy))
    })
}

pub fn run(root: &Path, select_worker: fn(&Path) -> Result<PathBuf>) -> Result<()> {
    guest::require_vm(SUITE)?;
    let dir = guest::artifact_dir(root, SUITE)?;
    let private = dir.join("private");
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
    ensure!(
        private.canonicalize()? == private
            && fs::metadata(&private)?.uid() == unsafe { libc::geteuid() },
        "expected private guest directory"
    );
    let mut records = Vec::new();
    let result = (|| -> Result<Value> {
        let before = front()?;
        session(root, &private, &select_worker(root)?, "one", |client| {
            let initial = status(client)?;
            ensure!(
                initial["mode"] == "never"
                    && initial["allowedNow"] == false
                    && initial["persistent"] == true,
                "unexpected initial foreground policy"
            );
            let denied = refusal(&authorize(client)?, "foreground_blocked_by_policy")?;
            records.push(json!({"initial":initial,"neverText":denied}));
            let idle = set_mode(&private, client, "when_idle", 3600)?;
            ensure!(
                idle["idleSeconds"] == 3600 && idle["allowedNow"] == false,
                "idle threshold not enforced"
            );
            let denied = refusal(&authorize(client)?, "foreground_blocked_by_policy")?;
            records.push(json!({"whenIdle":idle,"idleText":denied}));
            let always = set_mode(&private, client, "always", 30)?;
            ensure!(
                always["allowedNow"] == true && success(&authorize(client)?)?["mode"] == "always",
                "always mode did not authorize"
            );
            let file = private.join("foreground-policy.json");
            ensure!(
                fs::metadata(&file)?.permissions().mode() & 0o777 == 0o600,
                "foreground policy file not owner-only"
            );
            let persisted: Value = serde_json::from_slice(&fs::read(file)?)?;
            records.push(json!({"always":always,"persisted":persisted}));
            Ok(())
        })?;
        session(root, &private, &select_worker(root)?, "two", |client| {
            let restored = status(client)?;
            ensure!(
                restored["mode"] == "always" && restored["allowedNow"] == true,
                "policy lost on app restart"
            );
            records.push(json!({"restored":restored}));
            verify_focus(&before)
        })?;
        let trace: Vec<Value> = fs::read_to_string(private.join("app-trace.jsonl"))?
            .lines()
            .filter(|l| !l.is_empty())
            .map(serde_json::from_str)
            .collect::<serde_json::Result<_>>()?;
        let auth: Vec<_> = trace
            .iter()
            .filter(|e| span(e, "engine.authorize_foreground"))
            .collect();
        let count = |v: &str| auth.iter().filter(|e| e["fields"]["outcome"] == v).count();
        ensure!(
            count("refused") == 2 && count("success") == 1,
            "unexpected foreground authorization trace"
        );
        Ok(
            json!({"outcome":"passed","records":records,"socketRemoved":!private.join("engine.sock").try_exists()?,"authorization":auth,"traceEvents":trace.len()}),
        )
    })();
    let receipt = match &result {
        Ok(report) => report.clone(),
        Err(e) => json!({"outcome":"failed","records":records,"error":format!("{e:#}")}),
    };
    guest::publish(&dir, &receipt)?;
    println!("{}", json!({"outcome":receipt["outcome"],"directory":dir}));
    result.map(|_| ())
}
