//! The steps every case is built from: launch again, open one window, wait for its creation,
//! and read the answer.
use super::{
    OWNER,
    lab::{Lab, Wire},
    support::{WAIT, eventually, object, text},
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// The payload of a successful reply. A refusal fails with the engine's own error.
pub(super) fn data(reply: &Value) -> Result<Value> {
    ensure!(truthy(&reply["ok"]), "{}", reply["error"]);
    Ok(reply["data"]["data"].clone())
}

pub(super) fn refused(reply: &Value, code: &str) -> Result<()> {
    ensure!(
        reply["ok"] == false && reply["error"]["code"] == code,
        "expected refusal {code}, got ok={} code={}",
        reply["ok"],
        reply["error"]["code"]
    );
    Ok(())
}

fn target(pid: i64) -> String {
    object(&[("kind", text("pid")), ("pid", pid.to_string())])
}

pub(super) fn pid_of(state: &Value) -> Result<i64> {
    state["pid"].as_i64().context("fixture state has no pid")
}

fn window_ids(state: &Value) -> Result<BTreeSet<i64>> {
    state["windows"]
        .as_array()
        .context("fixture state has no windows")?
        .iter()
        .map(|window| {
            window["windowId"]
                .as_i64()
                .context("fixture window has no id")
        })
        .collect()
}

/// The engine's reading of the app's windows, for one pid and never truncated.
pub(super) fn fixture_windows(lab: &Lab, pid: i64) -> Result<Value> {
    let snapshot = data(&lab.call(
        &object(&[
            ("method", text("system_read")),
            ("kind", text("app")),
            ("target", target(pid)),
        ]),
        OWNER,
        &Wire::default(),
    )?)?;
    ensure!(
        snapshot["app"]["pid"].as_i64() == Some(pid),
        "system_read answered for another app"
    );
    ensure!(
        snapshot["truncated"] == false,
        "system_read truncated the window list"
    );
    Ok(snapshot)
}

pub(super) fn engine_window(snapshot: &Value, id: i64) -> Result<Value> {
    snapshot["windows"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["windowId"].as_i64() == Some(id)))
        .filter(|row| row["title"].as_str().is_some_and(|title| !title.is_empty()))
        .cloned()
        .with_context(|| format!("the engine reports no titled window {id}"))
}

pub(super) fn title(window: &Value) -> Result<&str> {
    window["title"].as_str().context("window has no title")
}

/// Start the already running fixture again. Nothing about the process or its windows changes.
pub(super) fn reopen(lab: &Lab, pid: i64, wire: &Wire) -> Result<Value> {
    let before = lab.read_state()?;
    ensure!(
        pid_of(&before)? == pid,
        "fixture pid changed before the launch"
    );
    let app = lab
        .bundle
        .to_str()
        .context("fixture path is not UTF-8")?
        .to_owned();
    let reply = data(&lab.call(
        &object(&[
            ("method", text("start_app")),
            ("app", text(&app)),
            ("placement", text("none")),
        ]),
        OWNER,
        wire,
    )?)?;
    ensure!(
        reply["status"] == "dispatched",
        "start_app status is {}",
        reply["status"]
    );
    ensure!(
        reply["app"]["pid"].as_i64() == Some(pid),
        "start_app answered for another process"
    );
    let after = lab.read_state()?;
    ensure!(
        after["launchedAt"] == before["launchedAt"],
        "the fixture was relaunched"
    );
    ensure!(
        window_ids(&after)? == window_ids(&before)?,
        "reopening changed the fixture's windows"
    );
    Ok(json!({"before": before, "reply": reply, "after": after}))
}

/// Have the fixture open one window and confirm it three ways: the fixture's own state, the
/// independent CoreGraphics inventory, and the engine's titled row.
pub(super) fn open_window(lab: &Lab, pid: i64) -> Result<Value> {
    let before = lab.read_state()?;
    ensure!(
        pid_of(&before)? == pid,
        "fixture pid changed before the new window"
    );
    let prior = window_ids(&before)?;
    lab.command("window")?;
    let after = eventually(
        "one new owned fixture window exists",
        WAIT,
        || lab.read_state(),
        |state| {
            state["pid"].as_i64() == Some(pid)
                && state["windows"]
                    .as_array()
                    .is_some_and(|rows| rows.len() == prior.len() + 1)
        },
    )?;
    let now = window_ids(&after)?;
    ensure!(prior.is_subset(&now), "an earlier fixture window vanished");
    let new_id = *now
        .difference(&prior)
        .next()
        .context("the fixture reports no new window")?;
    eventually(
        "new fixture window is present in the independent CG inventory",
        WAIT,
        || lab.probe(),
        |probe| {
            truthy(&probe["windowListComplete"])
                && probe["windows"].as_array().is_some_and(|rows| {
                    rows.iter().any(|row| {
                        row["pid"].as_i64() == Some(pid) && row["id"].as_i64() == Some(new_id)
                    })
                })
        },
    )?;
    let window = engine_window(&fixture_windows(lab, pid)?, new_id)?;
    Ok(json!({"before": before, "after": after, "window": window}))
}

/// Wait 500 ms, without observing, for a window with exactly this title to be created.
pub(super) fn created_wait(lab: &Lab, pid: i64, session: &str, title: &str) -> Result<Value> {
    data(&lab.call(
        &object(&[
            ("method", text("compatibility_wait")),
            ("target", target(pid)),
            (
                "conditions",
                format!(
                    "[{}]",
                    object(&[
                        ("kind", text("window")),
                        ("event", text("created")),
                        ("type", text("window")),
                        ("title", text(title)),
                        ("exact", "true".into()),
                    ])
                ),
            ),
            ("timeoutMs", "500".into()),
            ("observe", "false".into()),
        ]),
        session,
        &Wire::default(),
    )?)
}

/// The wait ended by timeout with a baseline and no latch. `since` is `start_app` only where
/// the launch baseline is what the wait was measured from.
pub(super) fn assert_timeout(result: &Value, since: Option<&str>) -> Result<()> {
    let first = &result["conditions"][0];
    ensure!(result["matched"] == false, "the wait matched");
    ensure!(
        result["trigger"] == "timeout",
        "trigger is {}",
        result["trigger"]
    );
    ensure!(
        result["matchedConditions"]
            .as_array()
            .is_some_and(Vec::is_empty),
        "conditions were reported as matched"
    );
    ensure!(
        first["baselineAvailable"] == true,
        "no baseline was available"
    );
    ensure!(first["latched"] == false, "the condition latched");
    let reported = &first["detail"]["since"];
    match since {
        Some(expected) => ensure!(reported == expected, "since is {reported}"),
        None => ensure!(reported.is_null(), "unexpected since {reported}"),
    }
    Ok(())
}
