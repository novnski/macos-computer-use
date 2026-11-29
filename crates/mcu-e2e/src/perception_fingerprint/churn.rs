//! The one tree difference a paired capture tolerates, and every edge of it. The fixture moves
//! its stand-in title-bar subtree from the value getter, between the pair's two reads. Tolerated
//! and refused modes share that trigger, so a mode that fired outside the pair cannot pass.
use super::{
    at_least, call, code, data, error, fixture::BUNDLE, fixture::Fixture, images, leaks, message,
    number, refused, truthy,
};
use crate::mcp::Mcp;
use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde_json::{Value, json};

const ANCHOR: &str = "fingerprint-titlebar-anchor";
/// Refused with no image: mode, seeded children and the rule that must refuse it.
const REFUSED: &[(&str, u32, &str)] = &[
    ("gain-labelled", 0, "gained_not_blank"),
    ("gain-button", 0, "gained_not_blank"),
    ("gain-outside", 0, "gained_outside_titlebar"),
    ("gain-off-button", 0, "gained_outside_button"),
    // 32 removals cover both reads of all eight permitted capture attempts.
    ("remove", 32, "no_gained_row"),
    ("anchor-label", 0, "shared_row_changed"),
    ("reorder", 2, "removed_or_reordered"),
    ("gain-with-value", 0, "shared_row_changed"),
];

fn seed(fixture: &Fixture, children: u32) -> Result<()> {
    fixture.command(&format!("churn-seed:{children}"))?;
    fixture.until(&format!("seed {children}"), |s| {
        number(&s["churnChildren"], f64::from(children))
            && s["churnMode"] == ""
            && number(&s["churnFires"], 0.0)
    })?;
    Ok(())
}

/// Arm one mode, then run one paired read. The fixture must fire exactly once, on the first
/// value read, so the change lies between the pair's reads.
fn armed_pair(peer: &mut Mcp, fixture: &Fixture, mode: &str) -> Result<Value> {
    fixture.command(&format!("churn:{mode}"))?;
    fixture.until(&format!("arm {mode}"), |s| {
        s["churnMode"] == mode && number(&s["churnFires"], 0.0)
    })?;
    let reply = call(
        peer,
        "macos_observe",
        json!({"app":BUNDLE,"includeScreenshot":true,"format":"json"}),
        60,
    )?;
    let after = fixture.state()?;
    ensure!(
        number(&after["churnFires"], 1.0) && at_least(&after["churnReads"], 2.0),
        "{mode} did not fire once between two value reads: {after}"
    );
    Ok(reply)
}

/// Refused neighbours must remain different on every retry, unlike the one-shot success cases.
fn sustained_pair(
    peer: &mut Mcp,
    fixture: &Fixture,
    mode: &str,
    minimum: f64,
) -> Result<(Value, Value)> {
    fixture.command(&format!("churn-repeat:{mode}"))?;
    let before = fixture.until(&format!("arm sustained {mode}"), |s| {
        truthy(&s["churnRepeating"]) && s["churnMode"] == mode && number(&s["churnFires"], 0.0)
    })?;
    let paired = (|| -> Result<(Value, Value)> {
        let reply = call(peer, "macos_screenshot", json!({"app":BUNDLE}), 60)?;
        let after = fixture.state()?;
        ensure!(
            after["churnRepeating"] == true && after["churnMode"] == mode,
            "{mode} did not stay armed"
        );
        ensure!(
            at_least(&after["churnFires"], minimum) && after["churnFires"] == after["churnReads"],
            "{mode} did not change on every value read: {after}"
        );
        ensure!(after["clicks"] == before["clicks"], "{mode} sent input");
        Ok((
            reply,
            json!({"fires":after["churnFires"],"reads":after["churnReads"]}),
        ))
    })();
    let disarmed = fixture.command("churn-disarm").and_then(|()| {
        fixture.until(&format!("disarm sustained {mode}"), |s| {
            !truthy(&s["churnRepeating"]) && s["churnMode"] == ""
        })
    });
    match (paired, disarmed) {
        (Err(e), Err(d)) => bail!("{e:#}; the fixture also stayed armed: {d:#}"),
        (Err(e), _) => Err(e),
        (Ok(_), Err(d)) => Err(d),
        (Ok(pair), Ok(_)) => Ok(pair),
    }
}

/// The published tree is `before` plus blank groups under the anchor, with its image, and every
/// parent it names is one of its rows.
fn tolerated<'a>(
    mode: &str,
    reply: &'a Value,
    anchor_count: f64,
    groups: usize,
    record: &mut Vec<Value>,
) -> Result<&'a Vec<Value>> {
    let view = data(reply);
    record.push(json!({
        "mode":mode,
        "images":images(reply)?,
        "rows":view["elements"].as_array().map(Vec::len),
        "code":error(reply)["code"],
        "message":error(reply)["message"].as_str().map(|m| m.chars().take(900).collect::<String>()),
    }));
    ensure!(!refused(reply), "{mode}: {}", error(reply));
    ensure!(images(reply)? == 1, "{mode} did not return one image");
    ensure!(
        truthy(&view["observationId"]) && truthy(&view["screenshot"]["pixelWidth"]),
        "{mode} did not publish its observation and image size"
    );
    let rows = view["elements"]
        .as_array()
        .with_context(|| format!("{mode} published no rows"))?;
    let ids = rows
        .iter()
        .map(|row| row["elementId"].as_str())
        .collect::<Option<std::collections::HashSet<_>>>()
        .with_context(|| format!("{mode} published a row without an identifier"))?;
    ensure!(ids.len() == rows.len(), "{mode} published duplicate IDs");
    ensure!(
        rows.iter().all(|row| row
            .get("parent")
            .is_none_or(|parent| parent.as_str().is_some_and(|id| ids.contains(id)))),
        "{mode} published a row whose parent is not in the tree"
    );
    let anchor = rows
        .iter()
        .find(|row| row["identifier"] == ANCHOR)
        .with_context(|| format!("{mode} lost the title-bar anchor"))?;
    ensure!(
        number(&anchor["childCount"], anchor_count),
        "{mode} anchor count is {}",
        anchor["childCount"]
    );
    let mut subtree = vec![anchor["elementId"].as_str().unwrap_or_default()];
    for row in rows {
        if row["parent"].as_str().is_some_and(|p| subtree.contains(&p)) {
            ensure!(
                row["role"] == "AXGroup",
                "{mode} anchor subtree holds a {}",
                row["role"]
            );
            subtree.push(row["elementId"].as_str().unwrap_or_default());
        }
    }
    ensure!(
        subtree.len() - 1 == groups,
        "{mode} published {} group rows",
        subtree.len() - 1
    );
    Ok(rows)
}

fn refusal(
    mode: &str,
    reply: &Value,
    reason: &str,
    mutation: Value,
    record: &mut Vec<Value>,
) -> Result<()> {
    let found = Regex::new("titlebar_publication=([a-z_]+)")?
        .captures(message(reply))
        .map(|rule| rule[1].to_owned());
    record.push(json!({
        "mode":mode,
        "mutation":mutation,
        "code":error(reply)["code"],
        "images":images(reply)?,
        "reason":found,
    }));
    ensure!(
        refused(reply) && code(reply) == "observation_changed",
        "{mode} was not refused as observation_changed"
    );
    ensure!(images(reply)? == 0, "{mode} returned pixels");
    ensure!(
        found.as_deref() == Some(reason),
        "{mode} was refused by {found:?}, not {reason}"
    );
    ensure!(
        !leaks(&error(reply).to_string()),
        "{mode} refusal leaked fixture content"
    );
    Ok(())
}

fn pairs(
    peer: &mut Mcp,
    fixture: &Fixture,
    passed: &mut Vec<Value>,
    refusals: &mut Vec<Value>,
) -> Result<()> {
    // Tolerated: one blank group appears under the button.
    seed(fixture, 0)?;
    let first = armed_pair(peer, fixture, "gain-group")?;
    let rows = tolerated("gain-group", &first, 1.0, 1, passed)?;

    // That tree still carries ordinary one-use authority.
    let counter = rows
        .iter()
        .find(|row| row["identifier"] == "fingerprint-counter")
        .map(|row| row["elementId"].clone())
        .filter(truthy)
        .context("the counter button is not in the published tree")?;
    let target = json!({"observationId":data(&first)["observationId"],"elementId":counter});
    let before = fixture.state()?["clicks"].as_f64().unwrap_or(f64::NAN);
    let click = call(peer, "macos_click", target.clone(), 60)?;
    ensure!(
        !refused(&click) && data(&click)["dispatched"] == true,
        "click from the tolerated pair was not dispatched: {}",
        error(&click)
    );
    fixture.until("one click from the tolerated pair", |s| {
        number(&s["clicks"], before + 1.0)
    })?;
    let replay = call(peer, "macos_click", target, 60)?;
    ensure!(
        refused(&replay)
            && code(&replay) == "stale_observation"
            && number(&fixture.state()?["clicks"], before + 1.0),
        "the tolerated observation was not one-use"
    );

    // Tolerated: a second group under the first, which leaves the button's child count alone.
    let nested = armed_pair(peer, fixture, "gain-nested")?;
    tolerated("gain-nested", &nested, 1.0, 2, passed)?;
    // Tolerated: the whole chain in one pair, which raises the button's count.
    seed(fixture, 0)?;
    let chain = armed_pair(peer, fixture, "gain-chain")?;
    tolerated("gain-chain", &chain, 1.0, 2, passed)?;

    // Refused, with no image: every other difference, including this churn plus a real change.
    for (mode, children, reason) in REFUSED {
        seed(fixture, *children)?;
        let (reply, mutation) = sustained_pair(peer, fixture, mode, 2.0)?;
        refusal(mode, &reply, reason, mutation, refusals)?;
        ensure!(
            *mode != "gain-with-value"
                || message(&reply).contains("value_fingerprint_changed=true"),
            "gain-with-value refusal does not name the value change"
        );
    }

    // Refused, with no image: the window moves. Capture may refuse before the second read.
    seed(fixture, 0)?;
    let (moved, mutation) = sustained_pair(peer, fixture, "gain-with-geometry", 1.0)?;
    refusals.push(json!({
        "mode":"gain-with-geometry",
        "mutation":mutation,
        "code":error(&moved)["code"],
        "images":images(&moved)?,
    }));
    ensure!(images(&moved)? == 0, "a moved window returned pixels");
    seed(fixture, 0)
}

pub(super) fn verify(peer: &mut Mcp, fixture: &Fixture, evidence: &mut Value) -> Result<()> {
    let (mut passed, mut refusals) = (Vec::new(), Vec::new());
    let outcome = pairs(peer, fixture, &mut passed, &mut refusals);
    evidence["titlebarChurn"] = json!({"tolerated":passed,"refused":refusals});
    outcome
}
