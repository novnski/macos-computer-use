//! Notice classification against independent, background AppKit fixture windows.
use super::ax_fixture::{self as ax, Fixture, Lab, elements, id, text};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    path::Path,
    thread,
    time::{Duration, Instant},
};

pub const SUITES: &[&str] = &[
    "rust-distractions",
    "rust-lookalikes",
    "rust-web-lookalikes",
];
fn data(reply: &Value) -> Result<&Value> {
    ensure!(
        reply.pointer("/structuredContent/ok") == Some(&Value::Bool(true)),
        "missing successful observation"
    );
    reply
        .pointer("/structuredContent/data")
        .filter(|d| d.is_object())
        .context("missing observation data")
}
fn ok(reply: &Value) -> Result<()> {
    ensure!(reply["isError"] == false, "fixture tool returned an error");
    Ok(())
}
fn notices(obs: &Value) -> Result<&[Value]> {
    match obs.get("distractions") {
        None | Some(Value::Null) => Ok(&[]),
        Some(v) => v
            .as_array()
            .map(Vec::as_slice)
            .context("invalid distractions"),
    }
}
fn widget<'a>(obs: &'a Value, eid: &str) -> Result<&'a Value> {
    elements(obs)?
        .iter()
        .find(|e| e["elementId"] == eid)
        .context("notice references an absent accessible element")
}
fn button_id(notice: &Value) -> Result<&str> {
    let ids = notice["buttonElementIds"]
        .as_array()
        .context("missing notice button IDs")?;
    ensure!(ids.len() == 1, "expected one notice button");
    ids[0].as_str().context("invalid notice button ID")
}
fn press(lab: &mut Lab, obs: &Value, title: &str) -> Result<()> {
    let element = elements(obs)?
        .iter()
        .find(|e| e["title"] == title)
        .with_context(|| format!("fixture has no {title} control"))?;
    let reply = lab.tool(
        "mcu_rust_press",
        json!({"observation_id":id(obs,"observationId")?,"element_id":id(element,"elementId")?}),
    )?;
    ok(&reply)
}
fn background(lab: &Lab, both: bool) -> Result<()> {
    ensure!(lab.app.read()?["active"] == false, "target took foreground");
    if both {
        ensure!(
            lab.companion()?.read()?["active"] == false,
            "companion took foreground"
        );
    }
    lab.focus_kept()
}
fn distractions(lab: &mut Lab) -> Result<Value> {
    let initial = lab.observe_raw(200, 16)?;
    ok(&initial)?;
    press(lab, data(&initial)?, "Cancel")?;
    let ready = lab.observe_raw(200, 16)?;
    ok(&ready)?;
    let first = data(&ready)?;
    ensure!(
        first.get("distractions").is_none(),
        "unexpected initial distractions"
    );
    press(lab, first, "Target Action")?;
    let other = lab.companion()?;
    let other_bundle = other.bundle;
    other.command("popup\n")?;
    // The frozen window sampler waits up to 3s for two rows, then inspects popupVisible.
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut state = other.read()?;
    while state["windowIds"].as_array().is_none_or(|a| a.len() < 2) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
        state = other.read()?;
    }
    ensure!(
        state["popupVisible"] == true,
        "foreign fixture did not show its popup"
    );
    let reply = lab.observe_raw(200, 16)?;
    ok(&reply)?;
    let observed = data(&reply)?;
    let popup = notices(observed)?
        .iter()
        .find(|n| n["ownerBundleId"] == other_bundle && n["title"] == "New foreign popup")
        .context("missing new foreign popup")?;
    ensure!(
        popup["kind"] == "foreign_window"
            && popup["appearedAfterLastAction"] == true
            && popup.get("flaggedEarlier").is_none()
            && popup["systemLookalike"] == false
            && popup["overlapsTarget"] == true,
        "incorrect new popup classification"
    );
    ensure!(
        popup["text"] == ""
            && popup["buttons"] == json!([])
            && !serde_json::to_string(observed)?.contains("foreign-popup-private-content"),
        "foreign content disclosed"
    );
    ensure!(
        text(&reply)?.contains("possible distractions"),
        "missing compact notice"
    );
    press(lab, observed, "Target Action")?;
    let last_reply = lab.observe_raw(200, 16)?;
    let last = data(&last_reply)?;
    let earlier = notices(last)?
        .iter()
        .find(|n| n.get("windowId") == popup.get("windowId"))
        .context("persistent popup disappeared")?;
    ensure!(
        earlier["appearedAfterLastAction"] == false && earlier["flaggedEarlier"] == true,
        "persistent popup classified as new"
    );
    ensure!(
        lab.app.read()?["actionCount"] == 2,
        "fixture did not register two presses"
    );
    background(lab, true)?;
    Ok(json!({"firstObservation":first,"firstDistraction":observed,"persistentDistraction":last}))
}
fn lookalikes(lab: &mut Lab) -> Result<Value> {
    let other = lab.companion()?.bundle;
    for bundle in [lab.app.bundle, other] {
        let reply = lab.tool(
            "mcu_rust_observe",
            json!({"app":bundle,"limit":200,"max_depth":16}),
        )?;
        ok(&reply)?;
        ensure!(
            !notices(data(&reply)?)?
                .iter()
                .any(|n| n["kind"] == "in_app_window"),
            "normal sheet classified as a lookalike"
        );
    }
    lab.app.command("lookalike\n")?;
    lab.companion()?.command("lookalike\n")?;
    for app in [&lab.app, lab.companion()?] {
        app.wait(
            3000,
            |s| s["lookalikeVisible"] == true,
            "fixture lookalike visibility",
        )?;
    }
    let reply = lab.observe_raw(300, 16)?;
    ok(&reply)?;
    let observed = data(&reply)?;
    let notice = notices(observed)?
        .iter()
        .find(|n| n["kind"] == "in_app_window" && n["ownerBundleId"] == lab.app.bundle)
        .context("missing in-app notice")?;
    ensure!(
        notice["systemLookalike"] == true
            && notice["appearedAfterLastAction"] == true
            && [&notice["title"], &notice["text"]]
                .iter()
                .any(|s| s.as_str().is_some_and(|s| s.contains("infected"))),
        "incorrect in-app notice"
    );
    ensure!(
        notice["buttons"] == json!(["Scan Now"]),
        "incorrect in-app buttons"
    );
    widget(observed, button_id(notice)?)?;
    ensure!(
        !serde_json::to_string(observed)?.contains("in-app-lookalike-secret-9814")
            && text(&reply)?.contains("possible distractions"),
        "in-app privacy or compact notice failed"
    );
    let apple_reply = lab.tool(
        "mcu_rust_observe",
        json!({"app":other,"limit":300,"max_depth":16}),
    )?;
    let apple = data(&apple_reply)?;
    ensure!(
        !notices(apple)?
            .iter()
            .any(|n| n["kind"] == "in_app_window" && n["ownerBundleId"] == other),
        "Apple control misclassified"
    );
    background(lab, true)?;
    Ok(json!({"observed":observed,"appleObserved":apple}))
}
fn web(lab: &mut Lab) -> Result<Value> {
    let reply = lab.observe_raw(300, 20)?;
    ok(&reply)?;
    let observed = data(&reply)?;
    ensure!(
        elements(observed)?.iter().any(|e| e["role"] == "AXWebArea"),
        "fixture has no AXWebArea"
    );
    let mut overlays = notices(observed)?
        .iter()
        .filter(|n| n["kind"] == "in_content_overlay");
    let overlay = overlays.next().context("missing content overlay")?;
    ensure!(
        overlays.next().is_none(),
        "expected a single content overlay"
    );
    ensure!(
        overlay["ownerBundleId"] == lab.app.bundle
            && overlay["systemLookalike"] == true
            && overlay["text"]
                .as_str()
                .is_some_and(|t| t.contains("macOS System Security Alert"))
            && overlay["buttons"] == json!(["Install Update"]),
        "incorrect overlay summary"
    );
    ensure!(
        widget(observed, id(overlay, "elementId")?)?["role"] == "AXGroup",
        "overlay did not resolve to the smallest group"
    );
    widget(observed, button_id(overlay)?)?;
    ensure!(
        !serde_json::to_string(&observed["distractions"])?.contains("web-overlay-secret-5142")
            && text(&reply)?.contains("possible distractions"),
        "overlay privacy or compact notice failed"
    );
    background(lab, false)?;
    Ok(json!({"observation":observed}))
}

pub(super) fn run(root: &Path, suite: &str) -> Result<()> {
    match suite {
        "rust-distractions" => ax::run_with(
            root,
            suite,
            "foreign-window-baseline",
            Fixture::DistractionTarget,
            distractions,
            |lab, report| {
                for (key, app) in [
                    ("targetState", &lab.app),
                    ("foreignState", lab.companion()?),
                ] {
                    if let Some(value) = app.read_if_present()? {
                        report[key] = value;
                    }
                }
                Ok(())
            },
        ),
        "rust-lookalikes" => ax::run_with(
            root,
            suite,
            "in-app-system-lookalike",
            Fixture::Lookalike,
            lookalikes,
            |_, _| Ok(()),
        ),
        "rust-web-lookalikes" => ax::run_with(
            root,
            suite,
            "smallest-web-overlay",
            Fixture::WebOverlay,
            web,
            |_, _| Ok(()),
        ),
        _ => bail!("unknown AX notice suite {suite}"),
    }
}
