//! Protected targets and live user blocklist refusals through the probe MCP interface.
use crate::ax_fixture::{Lab, elements, observation, refusal, span};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    thread,
    time::{Duration, Instant},
};

pub(super) fn protected(lab: &mut Lab) -> Result<Value> {
    let observed = lab.observe_raw(50, 8)?;
    let why = refusal(&observed, "security_dialog_protected")?;
    ensure!(
        why.contains("system_security"),
        "missing protected-target classification"
    );
    let capture = lab.tool("mcu_rust_screenshot", json!({"app":lab.app.bundle}))?;
    let capture_why = refusal(&capture, "security_dialog_protected")?;
    ensure!(
        !capture["content"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["type"] == "image")),
        "protected capture returned pixels"
    );
    ensure!(
        lab.app.read()?["active"] == false,
        "protected fixture became active"
    );
    lab.focus_kept()?;
    Ok(json!({"observeRefusal":why,"captureRefusal":capture_why}))
}
pub(super) fn protected_trace(trace: &[Value], _: &str, _: &mut Value) -> Result<()> {
    for op in ["engine.observe", "engine.capture"] {
        ensure!(
            trace.iter().any(|e| span(e, op)
                && e["fields"]["outcome"] == "refused"
                && e["fields"].get("elements").is_none()
                && e["fields"].get("pngBytes").is_none()),
            "{op} lacks a metadata-only refusal"
        );
    }
    Ok(())
}
enum Await {
    FirstAllow,
    CategoryRefusal,
    FinalAllow,
}
fn refresh(lab: &mut Lab, phase: Await) -> Result<Value> {
    let end = Instant::now() + Duration::from_secs(5);
    loop {
        let value = lab.observe_raw(50, 8)?;
        let refused = value["isError"] == true;
        if refused == matches!(phase, Await::CategoryRefusal) {
            return Ok(value);
        }
        if matches!(phase, Await::FirstAllow) {
            refusal(&value, "consent_denied")?;
        }
        thread::sleep(Duration::from_millis(100));
        ensure!(
            Instant::now() < end,
            "fixture policy did not refresh within five seconds"
        );
    }
}
pub(super) fn blocklist(lab: &mut Lab) -> Result<Value> {
    let domain = lab.preferences()?.name.clone();
    let blocked = refusal(&lab.observe_raw(50, 8)?, "consent_denied")?;
    ensure!(
        blocked.contains("Blocked Apps"),
        "missing configured blocklist refusal"
    );
    lab.preferences()?.clear()?;
    let allowed = observation(&refresh(lab, Await::FirstAllow)?)?;
    ensure!(
        allowed["app"]["pid"] == lab.app.pid
            && allowed["app"]["active"] == false
            && !elements(&allowed)?.is_empty(),
        "live unblocking did not return the background fixture"
    );
    lab.preferences()?.block_finance()?;
    let category = refusal(&refresh(lab, Await::CategoryRefusal)?, "consent_denied")?;
    lab.preferences()?.clear()?;
    let final_obs = observation(&refresh(lab, Await::FinalAllow)?)?;
    ensure!(
        final_obs["app"]["pid"] == lab.app.pid && lab.app.read()?["active"] == false,
        "final read did not reach the same background fixture"
    );
    lab.focus_kept()?;
    Ok(
        json!({"settingsDomain":domain,"blockedRefusal":blocked,"allowedObservation":allowed,"categoryRefusal":category,"finalObservation":final_obs}),
    )
}
pub(super) fn blocklist_trace(trace: &[Value], _: &str, report: &mut Value) -> Result<()> {
    let observations = trace.iter().filter(|e| span(e, "engine.observe"));
    ensure!(
        observations
            .clone()
            .any(|e| e["fields"]["outcome"] == "refused"
                && e["fields"]["errorCode"] == "user_blocked_refused"
                && e["fields"].get("elements").is_none()),
        "blocked read did not produce a metadata-only refusal"
    );
    ensure!(
        observations
            .clone()
            .any(|e| e["fields"]["outcome"] == "success"
                && e["fields"]["elements"].as_u64().is_some_and(|n| n > 0)),
        "missing successful bounded read after refresh"
    );
    report["observeSpans"] = json!(observations.count());
    Ok(())
}
