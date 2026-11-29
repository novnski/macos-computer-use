//! Real app process and shipped engine socket: identity, refusals, session ownership and
//! idle shutdown. Guest only.
//! Failure inventory: docs/research-map/evidence/engine-lifecycle-failure-modes.txt.
mod cleanup;
mod host;
mod lab;
mod sockets;
mod support;

use anyhow::{Context, Result, ensure};
use lab::{Lab, Worker};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::{fs, path::Path};
use support::{eventually, sha256_file, uuid_v4};

const SUITE: &str = "rust-engine-lifecycle";
const EVIDENCE: &str = "engine-lifecycle-evidence.json";

/// What cleanup still owes after the scenario stops, wherever it stopped.
#[derive(Default)]
struct Progress {
    connected: bool,
    stopped: bool,
    frozen_socket_absent: Option<bool>,
    served_socket_absent: Option<bool>,
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The payload of a successful reply. A refusal fails with the engine's own error.
fn data(reply: &Value) -> Result<Value> {
    ensure!(truthy(&reply["ok"]), "{}", reply["error"]);
    Ok(reply["data"]["data"].clone())
}

fn refused(reply: &Value, code: &str) -> Result<()> {
    ensure!(
        reply["ok"] == false,
        "expected refusal {code}, got a reply that was not refused"
    );
    ensure!(
        reply["error"]["code"] == code,
        "expected refusal {code}, got {}",
        reply["error"]["code"]
    );
    Ok(())
}

fn flag(status: &Value, name: &str, expected: bool) -> Result<()> {
    ensure!(
        status[name] == expected,
        "{name} is {}, expected {expected}",
        status[name]
    );
    Ok(())
}

fn count(status: &Value, name: &str, expected: f64) -> Result<()> {
    ensure!(
        status[name].as_f64() == Some(expected),
        "{name} is {}, expected {expected}",
        status[name]
    );
    Ok(())
}

fn status(lab: &mut Lab) -> Result<Value> {
    data(&lab.call(
        &[("method", json!("lifecycle")), ("action", json!("status"))],
        "installer-status",
    )?)
}

fn shutdown(lab: &mut Lab, instance: &Value) -> Result<Value> {
    lab.call(
        &[
            ("method", json!("lifecycle")),
            ("action", json!("shutdown_if_idle")),
            ("expectedInstanceId", instance.clone()),
        ],
        "installer-shutdown",
    )
}

fn accepted_ok(lab: &mut Lab, method: &str, session: &str) -> Result<Value> {
    let reply = lab.call(&[("method", json!(method))], session)?;
    ensure!(
        reply["ok"] == true,
        "{method} was refused: {}",
        reply["error"]
    );
    Ok(reply)
}

fn scenario(
    lab: &mut Lab,
    session: &str,
    select_worker: Worker,
    evidence: &mut Map<String, Value>,
    progress: &mut Progress,
) -> Result<()> {
    let first = eventually(
        "engine startup ownership recovery settles before idle shutdown tests",
        || status(lab),
        |value| !truthy(&value["busy"]) && !truthy(&value["stopping"]),
    )?;
    ensure!(
        Regex::new("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")?
            .is_match(first["instanceId"].as_str().unwrap_or_default()),
        "instanceId is not a version 4 UUID: {}",
        first["instanceId"]
    );
    ensure!(
        Regex::new("^[0-9a-f]{64}$")?.is_match(first["buildId"].as_str().unwrap_or_default()),
        "buildId is not a SHA-256: {}",
        first["buildId"]
    );
    ensure!(
        first["pid"].as_f64().is_some_and(|pid| pid > 0.0),
        "pid is not positive: {}",
        first["pid"]
    );
    count(&first, "activeRequests", 0.0)?;
    count(&first, "activeSessions", 0.0)?;
    flag(&first, "accepted", false)?;
    flag(&first, "stopping", false)?;
    flag(&first, "pendingCaptureConfirmation", false)?;
    flag(&first, "busy", false)?;
    let executable_sha256 = sha256_file(&select_worker(&lab.root)?)?;
    ensure!(
        first["buildId"] == executable_sha256.as_str(),
        "runtime identifies actual streamed executable bytes"
    );
    let repeated = status(lab)?;
    ensure!(
        repeated == first,
        "status reads neither enter admission nor create a connected session"
    );
    evidence.insert(
        "identity".into(),
        json!({"first": first, "repeated": repeated, "executableSha256": executable_sha256}),
    );

    let missing = lab.call(
        &[
            ("method", json!("lifecycle")),
            ("action", json!("shutdown_if_idle")),
        ],
        "system-a",
    )?;
    refused(&missing, "invalid_engine_frame")?;
    let malformed = lab.call(
        &[
            ("method", json!("lifecycle")),
            ("action", json!("shutdown_if_idle")),
            ("expectedInstanceId", json!("another-process")),
        ],
        "system-a",
    )?;
    refused(&malformed, "invalid_engine_frame")?;
    let mismatch = shutdown(lab, &json!(uuid_v4()))?;
    refused(&mismatch, "lifecycle_instance_mismatch")?;
    ensure!(
        status(lab)? == first,
        "identity failures preserve admission"
    );
    evidence.insert(
        "identityRefusals".into(),
        json!({"missing": missing, "malformed": malformed, "mismatch": mismatch}),
    );

    let registration = accepted_ok(lab, "session_connected", session)?;
    progress.connected = true;
    // Registration is idempotent for one live owner, without double counting.
    accepted_ok(lab, "session_connected", session)?;
    let live = status(lab)?;
    count(&live, "activeSessions", 1.0)?;
    count(&live, "activeRequests", 0.0)?;
    flag(&live, "busy", true)?;
    let denied = data(&shutdown(lab, &first["instanceId"])?)?;
    flag(&denied, "accepted", false)?;
    flag(&denied, "stopping", false)?;
    count(&denied, "activeSessions", 1.0)?;
    flag(&denied, "busy", true)?;
    let ended = lab.call(
        &[
            ("method", json!("turn_ended")),
            ("session_id", json!(session)),
        ],
        session,
    )?;
    ensure!(
        ended["ok"] == true,
        "turn_ended was refused: {}",
        ended["error"]
    );
    ensure!(
        status(lab)?["activeSessions"].as_f64() == Some(1.0),
        "ending a turn does not drop MCP/browser ownership"
    );
    evidence.insert(
        "connectedOwner".into(),
        json!({"registration": registration, "live": live, "denied": denied, "ended": ended}),
    );

    accepted_ok(lab, "session_disconnected", session)?;
    progress.connected = false;
    let idle = eventually(
        "disconnect ownership remains until actual cleanup acknowledges",
        || status(lab),
        |value| value["activeSessions"].as_f64() == Some(0.0) && !truthy(&value["busy"]),
    )?;
    count(&idle, "activeSessions", 0.0)?;
    flag(&idle, "busy", false)?;
    evidence.insert("afterDisconnect".into(), idle);

    let accepted = data(&shutdown(lab, &first["instanceId"])?)?;
    flag(&accepted, "accepted", true)?;
    flag(&accepted, "stopping", true)?;
    count(&accepted, "activeRequests", 0.0)?;
    count(&accepted, "activeSessions", 0.0)?;
    flag(&accepted, "busy", false)?;
    ensure!(
        accepted["instanceId"] == first["instanceId"],
        "accepted shutdown names another instance"
    );
    ensure!(
        accepted["buildId"] == executable_sha256.as_str(),
        "accepted shutdown names another build"
    );
    // The complete accepted frame is received before the app observes readiness and exits.
    // Frozen check: the suite watched `private/engine.sock`. The socket never lived there, so
    // this wait cannot fail. It is kept exactly and recorded under its own name.
    let frozen_path = lab.private.join("engine.sock");
    let frozen = eventually(
        "accepted lifecycle response drains before app exit removes its socket",
        || Ok(!frozen_path.exists()),
        |absent| *absent,
    );
    progress.frozen_socket_absent = Some(frozen.is_ok());
    frozen?;
    // Native addition: the socket the app actually served must disappear.
    let served_path = lab.socket.clone();
    let served = eventually(
        "accepted shutdown removes the engine socket it served",
        || Ok(!served_path.exists()),
        |absent| *absent,
    );
    progress.served_socket_absent = Some(served.is_ok());
    served?;
    progress.stopped = true;
    evidence.insert("accepted".into(), accepted);
    Ok(())
}

/// Run the suite against the worker `select_worker` resolves for `root`. Evidence is written on every path that
/// reaches the scenario; a setup failure leaves `summary.json` instead.
pub fn run(root: &Path, select_worker: Worker) -> Result<()> {
    let root = root.canonicalize()?;
    let mut lab = lab::setup(&root, select_worker)?;
    let mut evidence = Map::new();
    let mut progress = Progress::default();
    let session = format!("lifecycle-{}", uuid_v4());
    let failure = scenario(
        &mut lab,
        &session,
        select_worker,
        &mut evidence,
        &mut progress,
    )
    .err();

    let mut cleanup_failures = Vec::new();
    if progress.connected
        && !progress.stopped
        && let Err(error) = accepted_ok(&mut lab, "session_disconnected", &session)
    {
        cleanup_failures.push(format!("{error:#}"));
    }
    let closed = lab.close();
    let sockets = lab.release_sockets();
    if sockets["outcome"] != "passed" {
        cleanup_failures.push(format!("socket directory cleanup failed: {sockets}"));
    }
    let closed = match closed {
        Ok(receipt) => receipt,
        Err(error) => {
            cleanup_failures.push(format!("{error:#}"));
            Value::Null
        }
    };
    let cleanup_error = (!cleanup_failures.is_empty()).then(|| cleanup_failures.join("; "));
    let path = lab.artifact.join(EVIDENCE);
    let written = fs::write(
        &path,
        serde_json::to_string_pretty(&json!({
            "suite": SUITE,
            "ok": failure.is_none() && cleanup_error.is_none(),
            "evidence": evidence,
            "error": failure.as_ref().map(|error| format!("{error:#}")),
            "cleanupError": cleanup_error,
            "transport": "production engine socket",
            "nativeProcess": true,
            "additionalRequiredCoverage": [
                "recording/Vision/SCK liveness",
                "pending confirmation",
                "teach/workflow ownership",
                "AgentDesk ownership",
                "isolated browser cleanup",
                "concurrent request admission",
            ],
            // Readbacks the frozen runner did not record. Its keys above are unchanged.
            "nativeReadback": {
                "socketChecks": {
                    "frozen": {
                        "origin": "frozen suite",
                        "path": lab.private.join("engine.sock"),
                        "absent": progress.frozen_socket_absent,
                        "note": "This path never held the socket, so the frozen wait cannot fail.",
                    },
                    "served": {
                        "origin": "native addition",
                        "path": lab.socket,
                        "absent": progress.served_socket_absent,
                    },
                },
                "close": closed,
                "socketDirectory": sockets,
            },
        }))?,
    )
    .with_context(|| format!("write {}", path.display()));
    if let Some(error) = failure {
        return Err(error);
    }
    if let Some(error) = cleanup_error {
        anyhow::bail!("{error}");
    }
    written?;
    println!("PASS {SUITE}; artifact {}", path.display());
    Ok(())
}
