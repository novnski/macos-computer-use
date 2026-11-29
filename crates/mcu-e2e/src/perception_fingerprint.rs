//! Guest-only public MCP E2E: a native AX value changes only beyond the public 4,000-character
//! prefix. A paired capture must refuse it, authorize nothing, and recover on a stable look.
mod churn;
mod diagnostics;
mod fixture;
mod product;

use crate::{
    ax_fixture::{front, verify_focus},
    guest,
    mcp::Mcp,
};
use anyhow::{Context, Result, bail, ensure};
use fixture::{BUNDLE, Fixture};
use product::Product;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

const SUITE: &str = "perception-fingerprint";
const REPEAT: &str = "bun run vm run 27 perception-fingerprint";
const PRIVATE_MARKER: &str = "fixture-private-group-marker-7db2";

/// One public tool call with its own time limit. Protocol errors fail; tool refusals are returned.
fn call(peer: &mut Mcp, name: &str, arguments: Value, seconds: u64) -> Result<Value> {
    peer.set_request_timeout(Duration::from_secs(seconds))?;
    peer.tool(name, arguments)?
        .get("result")
        .cloned()
        .with_context(|| format!("{name} returned a protocol error"))
}
fn refused(reply: &Value) -> bool {
    reply["isError"] == true
}
fn data(reply: &Value) -> &Value {
    &reply["structuredContent"]["data"]
}
fn error(reply: &Value) -> &Value {
    &reply["structuredContent"]["error"]
}
fn code(reply: &Value) -> &str {
    error(reply)["code"].as_str().unwrap_or_default()
}
fn message(reply: &Value) -> &str {
    error(reply)["message"].as_str().unwrap_or_default()
}
fn image_blocks(reply: &Value) -> Result<Vec<&Value>> {
    Ok(reply["content"]
        .as_array()
        .context("tool result has no content list")?
        .iter()
        .filter(|item| item["type"] == "image")
        .collect())
}
fn images(reply: &Value) -> Result<usize> {
    Ok(image_blocks(reply)?.len())
}
/// JavaScript truthiness for the JSON values the fixture and the product publish.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0),
        Value::String(text) => !text.is_empty(),
        _ => true,
    }
}
fn number(value: &Value, expected: f64) -> bool {
    value.as_f64() == Some(expected)
}
fn at_least(value: &Value, floor: f64) -> bool {
    value.as_f64().is_some_and(|n| n >= floor)
}
/// Fixture content that must never reach an error: the private group marker or the long value.
fn leaks(text: &str) -> bool {
    text.contains(PRIVATE_MARKER) || text.contains(&"q".repeat(64))
}
fn element<'a>(observation: &'a Value, identifier: &str) -> Option<&'a Value> {
    observation["elements"]
        .as_array()?
        .iter()
        .find(|row| row["identifier"] == identifier)
}
/// Node's `Buffer.from(text, "base64")`: either alphabet, padding ends the data, other bytes are skipped.
fn base64(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut held, mut bits) = (0u32, 0u8);
    for byte in text.bytes() {
        let six = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        held = (held << 6 | u32::from(six)) & 0xffff;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((held >> bits) as u8);
        }
    }
    out
}

/// A stable pair, then a value that changes on every paired read: refused without pixels,
/// without content, and without leaving the earlier observation usable.
fn changed_value(
    peer: &mut Mcp,
    fixture: &Fixture,
    dir: &Path,
    evidence: &mut Value,
) -> Result<()> {
    let stable = call(
        peer,
        "macos_observe",
        json!({"app":BUNDLE,"includeScreenshot":true,"format":"json"}),
        60,
    )?;
    ensure!(!refused(&stable), "stable pair refused: {}", error(&stable));
    let observed = data(&stable);
    ensure!(
        truthy(&observed["observationId"]),
        "stable pair has no observation"
    );
    let (long, button) = element(observed, "fingerprint-long-value")
        .zip(element(observed, "fingerprint-counter"))
        .context("Fixture AX value or button missing")?;
    let prefix = long["value"].as_str().unwrap_or_default();
    ensure!(
        prefix == "q".repeat(4000),
        "public value is not the 4,000-character prefix ({} bytes)",
        prefix.len()
    );
    let image = *image_blocks(&stable)?
        .first()
        .context("stable pair returned no image")?;
    let png = base64(image["data"].as_str().unwrap_or_default());
    let pixels = |at: usize| {
        png.get(at..at + 4)
            .map(|b| f64::from(u32::from_be_bytes([b[0], b[1], b[2], b[3]])))
    };
    ensure!(
        pixels(16).is_some()
            && pixels(16) == observed["screenshot"]["pixelWidth"].as_f64()
            && pixels(20) == observed["screenshot"]["pixelHeight"].as_f64(),
        "image header and screenshot metadata disagree"
    );
    fs::write(dir.join("stable-pair.png"), &png)?;
    evidence["stablePair"] = json!({"imageBytes":png.len(),"prefixLength":prefix.chars().count()});

    fixture.send("arm")?;
    fixture.until("fixture arm", |s| {
        truthy(&s["armed"]) && number(&s["reads"], 0.0)
    })?;
    // The screenshot tool requires a coherent pair; macos_observe may publish a text-only successor.
    let changed = call(peer, "macos_screenshot", json!({"app":BUNDLE}), 60)?;
    let state = fixture.state()?;
    evidence["changed"] = json!({"state":state,"error":error(&changed),"images":images(&changed)?});
    let switches = state["switches"].as_f64().unwrap_or(-1.0);
    ensure!(
        number(&state["prefixLength"], 4000.0) && state["firstSuffix"] == "A",
        "fixture prefix or first suffix is wrong: {state}"
    );
    ensure!(
        state["armed"] == true,
        "mutation did not stay armed through retries"
    );
    ensure!(
        state["currentSuffix"] == format!("revision-{switches:.0}")
            && switches >= 2.0
            && number(&state["reads"], switches),
        "not every paired read changed the suffix: {state}"
    );
    ensure!(
        refused(&changed) && code(&changed) == "observation_changed",
        "changed value was not refused as observation_changed: {}",
        code(&changed)
    );
    for part in [
        "value_fingerprint_changed=true",
        "element_fields=none",
        "window_fields=none",
    ] {
        ensure!(message(&changed).contains(part), "refusal lacks {part}");
    }
    ensure!(
        !error(&changed).to_string().contains(&"q".repeat(64)),
        "refusal leaked the long value"
    );
    ensure!(images(&changed)? == 0, "refused pair returned pixels");

    let stale = call(
        peer,
        "macos_click",
        json!({"observationId":observed["observationId"],"elementId":button["elementId"]}),
        60,
    )?;
    let state = fixture.state()?;
    evidence["stale"] = json!({"error":error(&stale),"clicks":state["clicks"]});
    ensure!(
        refused(&stale) && code(&stale) == "stale_observation" && number(&state["clicks"], 0.0),
        "the earlier observation still authorized a click"
    );
    fixture.send("disarm")?;
    fixture.until("disarm after failed pair", |s| !truthy(&s["armed"]))?;
    Ok(())
}

/// A real window mutation gates the session; a failed pair must not count as the required look.
fn failed_pair_gate(peer: &mut Mcp, fixture: &Fixture, evidence: &mut Value) -> Result<()> {
    let look = json!({"app":BUNDLE,"format":"json"});
    let before = call(peer, "macos_observe", look.clone(), 60)?;
    ensure!(!refused(&before), "fresh look refused: {}", error(&before));
    let window = data(&before)["windows"][0]["windowId"].clone();
    ensure!(
        truthy(&window),
        "fresh look does not contain the fixture window"
    );
    let raise = call(
        peer,
        "macos_window",
        json!({"app":BUNDLE,"operation":"raise","windowId":window}),
        60,
    )?;
    ensure!(
        !refused(&raise) && data(&raise)["dispatched"] == true,
        "window raise was not dispatched: {}",
        error(&raise)
    );
    let menu = json!({"action":"invoke","app":BUNDLE,"path":["Actions","Increment Fingerprint"]});
    let blocked = |reply: &Value, clicks: &Value| {
        refused(reply) && code(reply) == "observation_required" && number(clicks, 0.0)
    };
    let blocked_before = call(peer, "macos_menu", menu.clone(), 60)?;
    ensure!(
        blocked(&blocked_before, &fixture.state()?["clicks"]),
        "menu was not gated after the window change"
    );
    fixture.send("arm")?;
    fixture.until("second fixture arm", |s| {
        truthy(&s["armed"]) && number(&s["reads"], 0.0)
    })?;
    let failed = call(peer, "macos_screenshot", json!({"app":BUNDLE}), 60)?;
    let failed_state = fixture.state()?;
    ensure!(
        truthy(&failed_state["armed"]) && at_least(&failed_state["switches"], 2.0),
        "native fixture did not change on every paired read: {failed_state}"
    );
    ensure!(
        refused(&failed) && code(&failed) == "observation_changed" && images(&failed)? == 0,
        "second armed pair was not refused without pixels"
    );
    let blocked_after = call(peer, "macos_menu", menu.clone(), 60)?;
    ensure!(
        blocked(&blocked_after, &fixture.state()?["clicks"]),
        "failed pairing authorized the menu"
    );
    fixture.send("disarm")?;
    fixture.until("disarm before recovery", |s| !truthy(&s["armed"]))?;
    let recovery = call(peer, "macos_observe", look, 60)?;
    ensure!(
        !refused(&recovery),
        "recovery refused: {}",
        error(&recovery)
    );
    let id = data(&recovery)["observationId"]
        .as_str()
        .unwrap_or_default();
    ensure!(
        id.len() == 36
            && id
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-')),
        "recovery observation has no identifier"
    );
    let resumed = call(peer, "macos_menu", menu, 60)?;
    ensure!(
        !refused(&resumed) && data(&resumed)["dispatched"] == true,
        "resumed menu was not dispatched: {}",
        error(&resumed)
    );
    let one = fixture.until("exactly one resumed menu action", |s| {
        number(&s["clicks"], 1.0)
    })?;
    evidence["failedPairGate"] = json!({
        "raise":raise["structuredContent"],
        "blockedBefore":error(&blocked_before),
        "failedPair":error(&failed),
        "failedState":failed_state,
        "blockedAfter":error(&blocked_after),
        "recoveryId":id,
        "finalClicks":one["clicks"],
    });
    Ok(())
}

fn session(
    root: &Path,
    dir: &Path,
    product: &Product,
    fixture: &mut Fixture,
    evidence: &mut Value,
) -> Result<()> {
    let focus = front()?;
    fixture.open(100)?;
    let mut peer = product.connect(root, dir, "perception-fingerprint-e2e")?;
    let probed = (|| -> Result<()> {
        changed_value(&mut peer, fixture, dir, evidence)?;
        failed_pair_gate(&mut peer, fixture, evidence)?;
        diagnostics::verify(&mut peer, fixture, dir, evidence)?;
        churn::verify(&mut peer, fixture, evidence)?;
        verify_focus(&focus).context("Perception fingerprint fixture")
    })();
    match (probed, peer.close()) {
        (Err(e), _) | (Ok(()), Err(e)) => Err(e),
        (Ok(()), Ok(())) => Ok(()),
    }
}

fn scenario(
    root: &Path,
    dir: &Path,
    stage_worker: fn(&Path) -> Result<PathBuf>,
    evidence: &mut Value,
) -> Result<()> {
    let mut fixture = Fixture::listed(root, dir)?;
    product::clear_test_app_rules();
    let worker = match product::explicit_worker() {
        Some(selected) => selected,
        None => stage_worker(root)?,
    };
    let product = Product::select(&worker)?;
    let probed = session(root, dir, &product, &mut fixture, evidence);
    let stopped = fixture.stop();
    let cleaned = product.cleanup(root);
    let mut problems = [probed, stopped, cleaned]
        .into_iter()
        .filter_map(Result::err)
        .map(|e| format!("{e:#}"));
    match problems.next() {
        None => Ok(()),
        Some(first) => bail!(
            "{}",
            problems.fold(first, |all, next| format!("{all}; cleanup: {next}"))
        ),
    }
}

/// `stage_worker` returns the worker bundle that holds the guest's grants and is consulted only
/// when `MACOS_COMPUTER_USE_APP_PATH` selects none. Staging and its authority checks stay with
/// the caller; this runner only verifies the launcher against the bundle's build receipt.
pub fn run(root: &Path, stage_worker: fn(&Path) -> Result<PathBuf>) -> Result<()> {
    guest::require_vm(SUITE)?;
    product::require_product_environment()?;
    let dir = guest::artifact_dir(root, SUITE)?;
    let mut evidence = json!({});
    let outcome = scenario(root, &dir, stage_worker, &mut evidence);
    let mut report = json!({"outcome":"passed","evidence":evidence,"repeat":REPEAT});
    // A passing result carries no failure field, as before.
    if let Err(failure) = &outcome {
        report["outcome"] = json!("failed");
        report["failure"] = json!(format!("{failure:#}"));
    }
    guest::publish(&dir, &report)?;
    outcome?;
    println!(
        "{{\"outcome\":\"passed\",\"artifact\":{}}}",
        serde_json::to_string(&dir.display().to_string())?
    );
    Ok(())
}
