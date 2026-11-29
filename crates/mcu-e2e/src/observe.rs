//! Guest-only Accessibility observation E2E. The AppKit Protocol Fixture supplies a large real
//! tree; the probe MCP server must return a bounded prefix and a window capture without activation.
mod checks;
mod fixture;

use crate::{
    ax_fixture::{front, text, verify_focus},
    guest,
    mcp::{Mcp, SDK_REPLY_LIMIT},
};
use anyhow::{Context, Result, bail, ensure};
use fixture::{BUNDLE, Fixture};
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::Path,
    process::Command,
    time::Duration,
};

const SUITE: &str = "rust-observe";

fn call(peer: &mut Mcp, name: &str, arguments: Value) -> Result<Value> {
    let reply = peer.tool(name, arguments)?;
    let result = reply
        .get("result")
        .with_context(|| format!("{name} returned a protocol error"))?;
    // A missing grant arrives here as the server's own refusal and fails the suite as it is.
    ensure!(
        result["isError"] == false,
        "{name} did not succeed: {}",
        text(result)
            .unwrap_or_default()
            .chars()
            .take(240)
            .collect::<String>()
    );
    Ok(result.clone())
}

fn observe(peer: &mut Mcp, option: Option<(&str, &str)>) -> Result<Value> {
    let mut arguments = json!({"app":BUNDLE,"limit":80,"max_depth":8});
    if let Some((name, value)) = option {
        arguments[name] = json!(value);
    }
    call(peer, "mcu_rust_observe", arguments)
}

fn probe(root: &Path, dir: &Path, pid: i32, peer: &mut Mcp) -> Result<Value> {
    let first = observe(peer, None)?;
    if let Some(data) = first.pointer("/structuredContent/data") {
        let mut pretty = serde_json::to_vec_pretty(data)?;
        pretty.push(b'\n');
        fs::write(dir.join("observation.json"), pretty)?;
    }
    let observation = checks::tree(&first, BUNDLE, pid)?;
    let repeated = checks::repeated(&observe(peer, Some(("format", "json")))?, &observation)?;
    let interactive = checks::interactive(&observe(peer, Some(("filter", "interactive")))?)?;
    let shot = call(peer, "mcu_rust_screenshot", json!({"app":BUNDLE}))?;
    let (metadata, png) = checks::capture(&shot)?;
    let capture = dir.join("rust-window.png");
    fs::write(&capture, png)?;
    let recognized = fixture::recognize(root, dir, &capture)?;
    checks::pixels(&recognized)?;
    Ok(json!({
        "fixturePid":pid,
        "observation":observation,
        "repeatedObservation":repeated,
        "interactiveObservation":interactive,
        "captureMetadata":metadata,
        "capturePath":capture.display().to_string(),
        "recognized":recognized,
    }))
}

fn scenario(root: &Path, dir: &Path) -> Result<Value> {
    let private = dir.join("private");
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    fs::set_permissions(&private, fs::Permissions::from_mode(0o700))?;
    let mut fixture = Fixture::stage(root, dir)?;
    let user_front = front()?;
    let mut server = Command::new(root.join("dist/mcu-server"));
    server
        .current_dir(root)
        .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
        .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
        .env("MACOS_COMPUTER_USE_TRACE_FILE", private.join("trace.jsonl"))
        .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
        .env("MACOS_COMPUTER_USE_RUN_ID", "rust-observe-e2e")
        .env("MACOS_COMPUTER_USE_SUITE", SUITE)
        .env("MACOS_COMPUTER_USE_TASK_ID", "protocol-fixture-tree")
        .env("MACOS_COMPUTER_USE_EPISODE_ID", "single")
        .stderr(fs::File::create(private.join("server.stderr"))?);
    fixture.open()?;
    let mut peer = Mcp::spawn(&mut server)?;
    // Command retains the child-side sockets; release them so an exited server reads as EOF.
    drop(server);
    peer.set_request_timeout(Duration::from_secs(30))?;
    // The capture reply carries the window PNG; the frozen client accepted it up to this size.
    peer.set_reply_limit(SDK_REPLY_LIMIT)?;
    let probed = (|| -> Result<Value> {
        peer.initialize("rust-observe-e2e")?;
        let report = probe(root, dir, fixture.pid, &mut peer)?;
        verify_focus(&user_front).context("Rust observation")?;
        Ok(report)
    })();
    let closed = peer.close();
    let stopped = fixture.stop();
    let mut report = match (probed, closed.and(stopped)) {
        (Err(e), Err(c)) => bail!("{e:#}; cleanup also failed: {c:#}"),
        (Err(e), _) | (_, Err(e)) => return Err(e),
        (Ok(report), Ok(())) => report,
    };
    let state = fixture.state()?;
    ensure!(
        state["clicks"].as_f64() == Some(0.0),
        "observation changed the fixture: {state}"
    );
    let stderr = fs::read(private.join("server.stderr"))?;
    ensure!(
        stderr.is_empty(),
        "Rust server stderr was not quiet: {}",
        String::from_utf8_lossy(&stderr[..stderr.len().min(400)])
    );
    let events = checks::trace(&fs::read_to_string(private.join("trace.jsonl"))?)?;
    report["traceEvents"] = json!(events);
    report["fixture"] = state;
    report["outcome"] = json!("passed");
    Ok(report)
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm(SUITE)?;
    let dir = guest::artifact_dir(root, SUITE)?;
    match scenario(root, &dir) {
        Ok(report) => {
            guest::publish(&dir, &report)?;
            println!("rust observe passed: {}", dir.display());
            Ok(())
        }
        Err(error) => {
            let failed = json!({"outcome":"failed","error":format!("{error:#}")});
            guest::publish(&dir, &failed)?;
            Err(error)
        }
    }
}
