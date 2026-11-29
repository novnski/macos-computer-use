//! A real app host owns the foreground policy. Observe it over two separate MCP sessions.
use crate::{
    ax_fixture::{front, refusal, span, success, verify_focus},
    guest,
    mcp::Mcp,
    operator_host::{Host, Suite, operator_command, tool, trace, until},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

const STATUS: &str = "mcu_rust_operator_status";
fn session(
    root: &Path,
    dir: &Path,
    app: &Path,
    turn: &str,
    scenario: impl FnOnce(&mut Mcp) -> Result<()>,
) -> Result<()> {
    let mut host = Host::start(root, dir, app, Suite::ForegroundPolicy, &format!("-{turn}"))?;
    let id = format!("foreground-session-{turn}");
    let mut client = host.connect(&id, &id, &format!("server-{turn}.stderr"))?;
    scenario(&mut client)?;
    client.close()?;
    host.stop()
}
fn status(client: &mut Mcp) -> Result<Value> {
    success(&tool(client, STATUS, json!({}))?)?
        .get("foregroundPolicy")
        .cloned()
        .context("missing foreground policy")
}
fn authorize(client: &mut Mcp) -> Result<Value> {
    tool(
        client,
        STATUS,
        json!({"foreground_operation":"foreground policy E2E"}),
    )
}
fn set_mode(dir: &Path, client: &mut Mcp, mode: &str, idle: u32) -> Result<Value> {
    operator_command(
        dir,
        json!({"action":"set_foreground_policy","mode":mode,"idle_seconds":idle}),
    )?;
    until(mode, || {
        let policy = status(client)?;
        Ok((policy["mode"] == mode).then_some(policy))
    })
}

pub fn run(root: &Path, select_worker: fn(&Path) -> Result<PathBuf>) -> Result<()> {
    let dir = Suite::ForegroundPolicy.workspace(root)?;
    let private = dir.join("private");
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
        let trace = trace(&private)?;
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
