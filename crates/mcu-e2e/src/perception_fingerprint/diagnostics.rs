//! Private unmatched-row metadata on a refused pair: bounded, content-free and attached only
//! for the listed fixture. The same executable under an unlisted bundle must get none of it.
use super::{
    at_least, call, code, error, fixture::Fixture, images, leaks, message, number, refused, truthy,
};
use crate::mcp::Mcp;
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    path::Path,
    thread,
    time::{Duration, Instant},
};

const TOP: &[&str] = &[
    "lost",
    "lostTotal",
    "lostSecureOmitted",
    "gained",
    "gainedTotal",
    "gainedSecureOmitted",
    "rowLimit",
];
const COUNTS: &[&str] = &[
    "lostTotal",
    "gainedTotal",
    "lostSecureOmitted",
    "gainedSecureOmitted",
    "rowLimit",
];
const ALLOWED: &[&str] = &[
    "index",
    "id",
    "parentId",
    "parentRole",
    "role",
    "subrole",
    "depth",
    "childCount",
    "frame",
    "actionCount",
    "enabled",
    "focused",
];
const NUMERIC: &[&str] = &[
    "index",
    "id",
    "parentId",
    "depth",
    "childCount",
    "actionCount",
];
const ROLES: &[&str] = &[
    "window",
    "group",
    "button",
    "scroll_area",
    "scroll_bar",
    "text_area",
    "text_field",
    "static_text",
    "layout_area",
    "missing",
    "other",
];
const SUBROLES: &[&str] = &[
    "none",
    "standard_window",
    "close_button",
    "zoom_button",
    "minimize_button",
    "other",
];
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// The engine's scan refusal carries a fixed stage, AX code and counts. Nothing from the app.
fn scan_reason(text: &str) -> Result<Option<String>> {
    Ok(
        Regex::new(r"secure-field scan could not complete \(([A-Za-z0-9_ ;=.,:-]{1,300})\)")?
            .captures(text)
            .map(|found| found[1].to_owned()),
    )
}

/// The fixture-only suffix: one JSON object closing the message, on a single line.
fn unshared(text: &str) -> Result<Option<String>> {
    Ok(
        Regex::new(r"fixture_unshared=(\{[^\n\r\u{2028}\u{2029}]*\})\)$")?
            .captures(text)
            .map(|found| found[1].to_owned()),
    )
}

fn vocabulary(metadata: &Value) -> Result<()> {
    let fields = metadata
        .as_object()
        .context("fixture diagnostics are not an object")?;
    let rows = |side: &str| metadata[side].as_array().cloned().unwrap_or_default();
    let (lost, gained) = (rows("lost"), rows("gained"));
    let group = |side: &[Value]| side.iter().any(|row| row["role"] == "group");
    ensure!(
        group(&lost) && group(&gained),
        "the swapped group is not among the lost and gained rows"
    );
    ensure!(
        at_least(&metadata["lostTotal"], 1.0) && at_least(&metadata["gainedTotal"], 1.0),
        "diagnostic totals are below one"
    );
    ensure!(
        fields.keys().all(|key| TOP.contains(&key.as_str())),
        "unexpected diagnostic top-level field"
    );
    for count in COUNTS {
        ensure!(
            metadata[*count]
                .as_f64()
                .is_some_and(|n| n >= 0.0 && n.fract() == 0.0 && n <= MAX_SAFE_INTEGER),
            "invalid diagnostic count {count}"
        );
    }
    ensure!(
        lost.len() <= 8 && gained.len() <= 8,
        "diagnostic rows exceed the limit of eight"
    );
    for row in lost.iter().chain(&gained) {
        let cells = row.as_object().context("diagnostic row is not an object")?;
        ensure!(
            cells.keys().all(|key| ALLOWED.contains(&key.as_str())),
            "unexpected diagnostic field"
        );
        let within = |key: &str, set: &[&str]| row[key].as_str().is_some_and(|v| set.contains(&v));
        ensure!(
            within("role", ROLES) && within("parentRole", ROLES) && within("subrole", SUBROLES),
            "diagnostic role outside the fixed vocabulary"
        );
        let present = |key: &str, valid: fn(&Value) -> bool| {
            cells.get(key).is_some_and(|v| v.is_null() || valid(v))
        };
        ensure!(
            NUMERIC.iter().all(|key| present(key, Value::is_number)),
            "invalid numeric diagnostic field"
        );
        ensure!(
            present("enabled", Value::is_boolean) && present("focused", Value::is_boolean),
            "invalid diagnostic flag"
        );
        ensure!(
            present("frame", |frame| frame
                .as_array()
                .is_some_and(|f| f.len() == 4 && f.iter().all(Value::is_number))),
            "invalid diagnostic frame"
        );
    }
    Ok(())
}

/// Arm the group swap, run one paired read, and check what the refusal may and may not carry.
fn probe(peer: &mut Mcp, fixture: &Fixture, enabled: bool, record: &mut Value) -> Result<()> {
    let app = fixture.pid.to_string();
    let initial = call(
        peer,
        "macos_observe",
        json!({"app":app,"format":"json"}),
        30,
    )?;
    ensure!(
        !refused(&initial),
        "fixture observation failed before arming"
    );
    fixture.send("arm-group")?;
    let armed = fixture.until("arm group", |s| {
        truthy(&s["groupArmed"]) && number(&s["groupSwitches"], 0.0)
    })?;
    let result = call(peer, "macos_screenshot", json!({"app":app}), 60)?;
    let after = fixture.state()?;
    fixture.send("disarm-group")?;
    fixture.until("disarm group", |s| !truthy(&s["groupArmed"]))?;
    let text = message(&result);
    let summary = |s: &Value| json!({"pid":s["pid"],"groupArmed":s["groupArmed"],"groupSwitches":s["groupSwitches"],"clicks":s["clicks"]});
    let reason = scan_reason(text)?;
    record["armed"] = summary(&armed);
    record["after"] = summary(&after);
    record["expectedErrorCode"] = json!(code(&result) == "observation_changed");
    record["errorCode"] = error(&result)["code"].clone();
    record["scanRefusalReason"] = json!(reason);
    record["images"] = json!(images(&result)?);
    ensure!(
        after["groupArmed"] == true,
        "group mutation did not stay armed through retries"
    );
    ensure!(
        at_least(&after["groupSwitches"], 2.0),
        "real AX getters did not keep replacing the fixture group during pairing"
    );
    ensure!(
        after["clicks"] == armed["clicks"],
        "diagnostic reads dispatched input"
    );
    ensure!(
        refused(&result) && code(&result) == "observation_changed",
        "armed pair refused with {:?} ({reason:?})",
        code(&result)
    );
    ensure!(images(&result)? == 0, "a refused pair returned pixels");
    ensure!(!leaks(text), "diagnostic leaked fixture content");
    let attached = unshared(text)?;
    if !enabled {
        ensure!(
            attached.is_none(),
            "an unlisted app must not receive fixture-only diagnostics"
        );
        return Ok(());
    }
    let metadata: Value =
        serde_json::from_str(&attached.context("private fixture diagnostics were not attached")?)
            .context("fixture diagnostic metadata was not valid JSON")?;
    vocabulary(&metadata)?;
    record["metadata"] = metadata;
    Ok(())
}

/// Passive: complete plain observations must agree three times over at least half a second.
fn settle(peer: &mut Mcp, app: &str) -> Result<()> {
    let started = Instant::now();
    let (mut previous, mut agreeing, mut since) = (None, 0, started);
    let (mut samples, mut rows) = (0, 0);
    while started.elapsed() < Duration::from_secs(10) {
        samples += 1;
        // A read that exceeds its limit fails the suite: this client cannot skip a late reply.
        let reply = call(peer, "macos_observe", json!({"app":app,"format":"json"}), 5)?;
        let view = &reply["structuredContent"]["data"];
        let complete = !refused(&reply)
            && view["elements"].is_array()
            && truthy(&view["windows"])
            && !truthy(&view["truncated"])
            && !truthy(&view["truncatedByTime"])
            && !truthy(&view["appUnresponsive"]);
        let signature = complete.then(|| (view["windows"].clone(), view["elements"].clone()));
        if let Some((_, elements)) = &signature {
            rows = elements.as_array().map_or(0, Vec::len);
        }
        let now = Instant::now();
        if signature.is_some() && signature == previous {
            agreeing += 1;
        } else {
            agreeing = usize::from(signature.is_some());
            since = now;
        }
        previous = signature;
        if agreeing >= 3 && now.duration_since(since) >= Duration::from_millis(500) {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
    bail!(
        "AX tree did not settle within 10000 ms (samples={samples}, agreeing={agreeing}, rows={rows})"
    )
}

/// The just-launched fixture must first give a stable pair, so the armed read tests the group
/// swap and not window start-up. Refused attempts are recorded and must carry no pixels.
fn stable_pair(peer: &mut Mcp, pid: i32, record: &mut Value) -> Result<()> {
    let app = pid.to_string();
    let mut attempts = Vec::new();
    record["stablePairAttempts"] = json!([]);
    let initial = call(
        peer,
        "macos_observe",
        json!({"app":app,"format":"json"}),
        30,
    )?;
    ensure!(
        !refused(&initial),
        "the just-launched fixture could not be observed"
    );
    for _ in 0..5 {
        let result = call(
            peer,
            "macos_observe",
            json!({"app":app,"includeScreenshot":true,"format":"json"}),
            60,
        )?;
        let count = images(&result)?;
        attempts.push(json!({
            "code":error(&result)["code"],
            "reason":scan_reason(message(&result))?,
            "images":count,
        }));
        record["stablePairAttempts"] = json!(attempts);
        if !refused(&result) {
            ensure!(count == 1, "a stable pair must return one image");
            return Ok(());
        }
        ensure!(count == 0, "a refused pair returned pixels");
        settle(peer, &app)?;
    }
    bail!(
        "the fixture never produced a stable pair: {}",
        json!(attempts)
    )
}

pub(super) fn verify(
    peer: &mut Mcp,
    listed: &Fixture,
    dir: &Path,
    evidence: &mut Value,
) -> Result<()> {
    let mut cases = Vec::new();
    let mut unlisted = None;
    let probed = (|| -> Result<()> {
        let mut allowed = json!({"mode":"fixture-allowed"});
        let outcome = probe(peer, listed, true, &mut allowed);
        cases.push(allowed);
        outcome?;
        let other = unlisted.insert(Fixture::unlisted(dir, &listed.binary)?);
        other.open(50)?;
        let mut denied = json!({"mode":"fixture-unlisted","pid":other.pid});
        let outcome = stable_pair(peer, other.pid, &mut denied)
            .and_then(|()| probe(peer, other, false, &mut denied));
        cases.push(denied);
        outcome
    })();
    let mut record = json!({"cases":cases});
    if let Err(failure) = &probed {
        record["failure"] = json!(format!("{failure:#}"));
    }
    // Whatever happened above, the unlisted fixture is asked to quit and its exit is confirmed.
    let quit = unlisted.as_mut().map(Fixture::quit);
    if let Some(quit) = &quit {
        record["cleanup"] = match quit {
            Ok(()) => json!({"attempted":true,"exited":true}),
            Err(e) => json!({"attempted":true,"exited":false,"error":format!("{e:#}")}),
        };
    }
    evidence["fixturePairDiagnostics"] = record;
    match (probed, quit.unwrap_or(Ok(()))) {
        (Err(failure), Err(cleanup)) => {
            bail!("fixture diagnostics and cleanup failed: {failure:#}; {cleanup:#}")
        }
        (Err(e), _) | (_, Err(e)) => Err(e),
        (Ok(()), Ok(())) => Ok(()),
    }
}
