//! Watcher log ingestion: complete lines only, each event once, byte offsets in UTF-8, and
//! refusal of a rewritten, truncated or undecodable log.
use super::rounds::Smoke;
use super::{Suite, items, same, with};
use anyhow::{Context, Result};
use serde_json::json;
use std::fs;

fn events<'a>(smoke: &'a Smoke, state: &'a str, log: &'a str) -> [&'a str; 7] {
    [
        "events",
        "--plan",
        &smoke.plan_path,
        "--state",
        state,
        "--log",
        log,
    ]
}

pub(crate) fn verify(suite: &mut Suite, smoke: &Smoke) -> Result<()> {
    let state = smoke.state.as_str();
    let log = suite.path("watch.log");
    fs::write(
        &log,
        "EVENT progress: 5 results\nEVENT stalled: no log line",
    )?;
    suite.ok(&events(smoke, state, &log))?;
    same!(items(&suite.read(state)?["events"])?.len(), 1);
    fs::write(
        &log,
        "EVENT progress: 5 results\nEVENT stalled: no log line for 420s\n",
    )?;
    suite.ok(&events(smoke, state, &log))?;
    suite.ok(&events(smoke, state, &log))?;
    let seen = suite.read(state)?;
    same!(items(&seen["events"])?.len(), 2);
    same!(seen["attention"], true);
    fs::write(&log, "EVENT progress: rewritten\n")?;
    suite.refused(&events(smoke, state, &log))?;
    let tampered = suite.path("tampered.json");
    suite.json(&tampered, &with(&smoke.plan, json!({"round": "edited"})))?;
    suite.refused(&["status", "--plan", &tampered, "--state", state])?;
    suite.check("complete-line watcher cursor, deduplication, attention and tamper rejection");

    let unicode_log = suite.path("unicode-watch.log");
    let first_line = "EVENT heartbeat: π\r\n";
    let unicode = format!("{first_line}EVENT progress: ✓\n");
    fs::write(&unicode_log, &unicode)?;
    let invalid_cursor_state = suite.path("invalid-cursor-state.json");
    suite.json(
        &invalid_cursor_state,
        &with(&suite.read(state)?, json!({"cursors": []})),
    )?;
    suite.refused(&events(smoke, &invalid_cursor_state, &unicode_log))?;
    suite.ok(&events(smoke, state, &unicode_log))?;
    let unicode_state = suite.read(state)?;
    same!(
        unicode_state["cursors"][unicode_log.as_str()]["bytes"],
        unicode.len()
    );
    let last = items(&unicode_state["events"])?
        .last()
        .context("the state holds no event")?;
    same!(last["offset"], first_line.len());
    fs::write(&unicode_log, first_line)?;
    suite.refused(&events(smoke, state, &unicode_log))?;
    let rotated = suite.path("unicode-watch-2.log");
    fs::write(&rotated, "EVENT progress: new file\n")?;
    suite.ok(&events(smoke, state, &rotated))?;
    let invalid_utf8 = suite.path("invalid-utf8.log");
    fs::write(&invalid_utf8, [0x45, 0x56, 0xff, 0x0a])?;
    suite.refused(&events(smoke, state, &invalid_utf8))?;
    suite.check(
        "watcher byte offsets handle UTF-8 and rotation paths; truncation and invalid UTF-8 fail",
    );
    Ok(())
}
