//! Grant-free waits over the visible waits fixture.
//!
//! Drives only `mcu_rust_wait` on the standalone probe server: passive bounded reads of one
//! exact identifier in the frontmost fixture. The runner starts no private engine and no worker
//! daemon, sets no test grants and sends no input. The fixture changes its own window on command
//! and stamps each change, which is the independent readback for every wait.

mod cases;
mod fixture;

use crate::{
    ax_app::checked,
    ax_fixture::{front, span},
    guest,
    mcp::Mcp,
};
use anyhow::{Context, Result, ensure};
use fixture::{Fixture, eventually};
use serde_json::{Value, json};
use std::{
    env, fs,
    os::unix::fs::DirBuilderExt,
    path::Path,
    process::Command,
    thread::sleep,
    time::{Duration, Instant},
};

const SUITE: &str = "waits-public";
const CLIENT: &str = "waits-public-e2e";
/// Never set here, and withheld from the server this runner starts.
const WITHHELD: [&str; 4] = [
    "MACOS_COMPUTER_USE_E2E_TEST_GRANTS",
    "MACOS_COMPUTER_USE_PRIVATE_ENGINE",
    "MACOS_COMPUTER_USE_PRIVATE_ENGINE_MODE",
    "MACOS_COMPUTER_USE_ENGINE_SOCKET",
];
/// The server stays open at least this long after the cancelled request was sent, so a wait
/// that only ended with the server cannot look like one that ended on cancellation.
const OPEN_AFTER_CANCEL_MS: u64 = 8_000;
const CANCELLED_SPAN_LIMIT_MS: f64 = 6_500.0;

/// Every frozen `e2e/waits.ts` case. `true`: the same user-visible behavior is checked here on
/// the native probe tool. `false`: checked only by the frozen suite, for the reason given.
/// The frozen suite drives `macos_wait` through a worker daemon, so its row stays in full.
const COVERAGE: [(u8, bool, &str); 27] = [
    (1, true, "invalid inputs are refused before waiting"),
    (2, true, "a condition that is already true returns at once"),
    (3, true, "an element appears"),
    (
        4,
        false,
        "needs a click on the returned observation; this runner sends no input",
    ),
    (5, false, "the probe wait has no enabled condition"),
    (6, true, "an element value changes"),
    (7, true, "an element disappears"),
    (8, false, "the probe wait has no focus condition"),
    (9, false, "the probe wait has no focus condition"),
    (10, false, "the probe wait has no window condition"),
    (11, false, "the probe wait has no sheet condition"),
    (12, false, "the probe wait has no application condition"),
    (13, false, "the probe wait has no file condition"),
    (14, false, "the probe wait sends no progress notifications"),
    (15, false, "the probe wait takes one condition"),
    (16, true, "a timeout is explicit and bounded"),
    (
        17,
        false,
        "an unresponsive target is not attempted in this runner",
    ),
    (
        18,
        false,
        "visual settling needs screen capture, which this runner never requests",
    ),
    (
        19,
        false,
        "drives macos_wait with a file condition and an observation",
    ),
    (
        20,
        false,
        "targets a background app; this runner waits only on the frontmost fixture",
    ),
    (
        21,
        false,
        "needs a click during the wait; this runner sends no input",
    ),
    (
        22,
        false,
        "needs actions during the wait; this runner sends no input",
    ),
    (
        23,
        false,
        "needs a turn end from the waiting client on a shared engine",
    ),
    (24, true, "request cancellation ends the wait"),
    (
        25,
        false,
        "server exit on disconnect is not asserted in this runner",
    ),
    (26, false, "needs operator controls on a shared engine"),
    (27, false, "needs operator controls on a shared engine"),
];

/// Replies that reached the wait handler, for the comparison with its finished spans.
#[derive(Default)]
struct Tally {
    answered: usize,
    refused: usize,
}

fn server(root: &Path, private: &Path) -> Result<Mcp> {
    let mut command = Command::new(root.join("dist/mcu-server"));
    command
        .current_dir(root)
        .env("MACOS_COMPUTER_USE_MIGRATION_PROBE", "1")
        .env("MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER", "0")
        .env("MACOS_COMPUTER_USE_TRACE_FILE", private.join("trace.jsonl"))
        .env("MACOS_COMPUTER_USE_LOG_STDERR", "0")
        .env("MACOS_COMPUTER_USE_RUN_ID", CLIENT)
        .env("MACOS_COMPUTER_USE_SUITE", SUITE)
        .env("MACOS_COMPUTER_USE_TASK_ID", "frontmost-fixture-waits")
        .env("MACOS_COMPUTER_USE_EPISODE_ID", "single")
        .stderr(fs::File::create(private.join("server.stderr"))?);
    for name in WITHHELD {
        command.env_remove(name);
    }
    let mut peer = Mcp::spawn(&mut command)?;
    // Command retains the child-side sockets; release them so an exited server reads as EOF.
    drop(command);
    peer.set_request_timeout(Duration::from_secs(30))?;
    peer.initialize(CLIENT)?;
    Ok(peer)
}

fn frontmost(fixture: &Fixture, when: &str) -> Result<()> {
    eventually(&format!("the fixture in front {when}"), 10_000, || {
        Ok((i64::from(front()?.1) == i64::from(fixture.pid)).then_some(()))
    })
}

fn scenario(peer: &mut Mcp, fixture: &mut Fixture, tally: &mut Tally) -> Result<Value> {
    frontmost(fixture, "before the first wait")?;
    let invalid = cases::invalid_inputs(peer, fixture, tally)?;
    // The first accepted wait also starts the passive reader, so it carries no latency bound.
    let appears = cases::appears(peer, fixture, tally)?;
    let already = cases::already_true(peer, fixture, tally)?;
    let cancelled_at = Instant::now();
    let cancellation = cases::cancellation(peer, fixture, tally)?;
    let value = cases::value_changes(peer, fixture, tally)?;
    let disappears = cases::disappears(peer, fixture, tally)?;
    let timeout = cases::timeout(peer, fixture, tally)?;
    let open = Duration::from_millis(OPEN_AFTER_CANCEL_MS);
    sleep(open.saturating_sub(cancelled_at.elapsed()));
    // Any late answer to the cancelled request would be the next frame on this connection.
    let last = cases::already_true(peer, fixture, tally)
        .context("after the cancelled wait, or a reply to the cancelled request")?;
    frontmost(fixture, "after the last wait")?;
    Ok(json!({
        "invalidInputs":invalid,
        "alreadyTrue":already,
        "elementAppears":appears,
        "requestCancellation":cancellation,
        "valueChanges":value,
        "elementDisappears":disappears,
        "explicitTimeout":timeout,
        "afterCancellation":last,
        "serverOpenAfterCancelMs":cancelled_at.elapsed().as_millis() as u64,
    }))
}

/// Finished `mcp.rust_wait` spans, read after the server exited.
fn spans(private: &Path, tally: &Tally) -> Result<Value> {
    let raw = fs::read_to_string(private.join("trace.jsonl"))?;
    let rows = raw
        .lines()
        .map(serde_json::from_str)
        .collect::<Result<Vec<Value>, _>>()?;
    let waits: Vec<&Value> = rows
        .iter()
        .filter(|row| span(row, "mcp.rust_wait"))
        .collect();
    let succeeded = waits
        .iter()
        .filter(|row| row["fields"]["outcome"] == "success")
        .count();
    let others: Vec<(String, f64)> = waits
        .iter()
        .filter(|row| row["fields"]["outcome"] != "success")
        .map(|row| {
            Ok((
                row["fields"]["outcome"]
                    .as_str()
                    .context("span outcome")?
                    .to_owned(),
                row["fields"]["durationMs"]
                    .as_f64()
                    .context("span duration")?,
            ))
        })
        .collect::<Result<_>>()?;
    ensure!(
        succeeded == tally.answered,
        "{succeeded} successful wait spans for {} answered waits",
        tally.answered
    );
    ensure!(
        others.len() == tally.refused + 1,
        "{} unsuccessful wait spans for {} refusals and one cancelled wait",
        others.len(),
        tally.refused
    );
    // The cancelled wait ran at least until its cancellation was sent; refusals return at once.
    let slow: Vec<&(String, f64)> = others
        .iter()
        .filter(|(_, ms)| *ms >= cases::CANCEL_AFTER_MS as f64 - 100.0)
        .collect();
    ensure!(
        slow.len() == 1,
        "expected one cancelled wait span, found {}",
        slow.len()
    );
    let (outcome, duration) = slow[0];
    ensure!(
        *duration < CANCELLED_SPAN_LIMIT_MS,
        "the cancelled wait ran for {} ms",
        duration.round()
    );
    // Recorded when the engine writes its own spans here; none may outlast a cancelled wait.
    let engine: Vec<f64> = rows
        .iter()
        .filter(|row| span(row, "engine.wait"))
        .filter_map(|row| row["fields"]["durationMs"].as_f64())
        .collect();
    ensure!(
        engine.iter().all(|ms| *ms < CANCELLED_SPAN_LIMIT_MS),
        "an engine wait outlasted the cancellation limit"
    );
    Ok(json!({
        "events":rows.len(),
        "waitSpans":waits.len(),
        "engineWaitSpans":engine.len(),
        "succeeded":succeeded,
        "refused":tally.refused,
        "cancelled":{"outcome":outcome,"durationMs":duration.round(),"budgetMs":cases::CANCELLED_BUDGET_MS},
    }))
}

/// Puts the app that was in front before the run back in front and reads it back.
fn restore(user: &(String, u32)) -> Result<Value> {
    if front()?.1 != user.1 {
        checked(Command::new("/usr/bin/open").args(["-b", &user.0]))?;
        eventually("the earlier frontmost app", 10_000, || {
            Ok((front()?.1 == user.1).then_some(()))
        })?;
    }
    Ok(json!({"bundleId":user.0,"pid":user.1,"inFront":true}))
}

fn session(root: &Path, dir: &Path, report: &mut Value) -> Result<()> {
    let private = dir.join("private");
    fs::DirBuilder::new().mode(0o700).create(&private)?;
    let user = front()?;
    let mut fixture = Fixture::stage(root, dir)?;
    let mut tally = Tally::default();
    let outcome = (|| {
        fixture.open()?;
        let mut peer = server(root, &private)?;
        let cases = scenario(&mut peer, &mut fixture, &mut tally)?;
        peer.close()?;
        Ok::<_, anyhow::Error>(cases)
    })();
    let mut errors = Vec::new();
    match outcome {
        Ok(cases) => {
            report["cases"] = cases;
            match spans(&private, &tally) {
                Ok(trace) => report["trace"] = trace,
                Err(error) => errors.push(format!("trace: {error:#}")),
            }
        }
        Err(error) => errors.push(format!("{error:#}")),
    }
    report["fixture"] = fixture.read().unwrap_or(Value::Null);
    match fixture.quit() {
        Ok(closed) => report["fixtureClosed"] = closed,
        Err(error) => errors.push(format!("fixture cleanup: {error:#}")),
    }
    match restore(&user) {
        Ok(restored) => report["frontRestored"] = restored,
        Err(error) => errors.push(format!("frontmost app not restored: {error:#}")),
    }
    report["errors"] = json!(errors);
    ensure!(errors.is_empty(), "{}", errors.join("; "));
    Ok(())
}

pub fn run(root: &Path) -> Result<()> {
    guest::require_vm(SUITE)?;
    let dir = guest::artifact_dir(root, SUITE)?;
    let ambient: Vec<&str> = WITHHELD
        .into_iter()
        .filter(|name| env::var_os(name).is_some())
        .collect();
    let mut report = json!({
        "suite":SUITE,
        "tool":"mcu_rust_wait",
        "server":"dist/mcu-server, standalone probe",
        "boundary":{
            "privateEngine":false,
            "workerDaemon":false,
            "testGrantsSetByRunner":false,
            "inputSent":false,
            "withheldFromServer":WITHHELD,
            "presentAroundRunner":ambient,
        },
        "frozenCases":COVERAGE.iter().map(|(case, native, note)| {
            json!({"case":case,"checkedHere":native,"note":note})
        }).collect::<Vec<_>>(),
        "frozenSuite":"bun e2e/waits.ts stays the obligation for all 27 cases",
    });
    let outcome = session(root, &dir, &mut report);
    report["ok"] = json!(outcome.is_ok());
    if let (Err(error), None) = (&outcome, report.get("errors")) {
        // Failed before the session could list its errors (directory, fixture build or seal).
        report["errors"] = json!([format!("{error:#}")]);
    }
    let path = guest::publish(&dir, &report)?;
    outcome?;
    println!("PASS {SUITE}; artifact {}", path.display());
    Ok(())
}
