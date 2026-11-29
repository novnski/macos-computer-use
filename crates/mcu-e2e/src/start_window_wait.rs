//! Launch-relative window waits against the real app host, with owned fixture windows and
//! enrolled engine sessions. Guest only.
mod lab;
mod steps;
mod support;

use anyhow::{Context, Result, bail, ensure};
use lab::{Lab, Wire, Worker};
use serde_json::{Map, Value, json};
use std::{
    fs,
    path::Path,
    thread,
    time::{Duration, Instant},
};
use steps::{
    assert_timeout, created_wait, data, engine_window, fixture_windows, open_window, pid_of,
    refused, reopen, title, truthy,
};
use support::{Aggregate, InputHold, WAIT, eventually, number, object, text, uuid_v4};

const OWNER: &str = "launch-wait-owner";
const PEER: &str = "launch-wait-peer";

/// The spans this trace id has written for `engine.start_app`. The host may still be writing
/// the last line, so it is ignored unless it ends with a newline.
fn start_spans(lab: &Lab, trace_id: &str) -> Result<Vec<Value>> {
    let raw = fs::read_to_string(lab.trace()).unwrap_or_default();
    let mut lines: Vec<&str> = raw.split('\n').collect();
    lines.pop();
    let mut spans = Vec::new();
    for line in lines.into_iter().filter(|line| !line.is_empty()) {
        let row: Value = serde_json::from_str(line)?;
        if row["traceId"] == trace_id && row["fields"]["operation"] == "engine.start_app" {
            spans.push(row);
        }
    }
    Ok(spans)
}

fn has(spans: &[Value], event: &str) -> bool {
    spans.iter().any(|row| row["event"] == event)
}

/// A launch that is waiting for the input lock has already passed outer admission. A mutation
/// admitted meanwhile must not disturb the baseline that launch goes on to set.
fn concurrent_admission(lab: &Lab, pid: i64) -> Result<Value> {
    let mut hold = InputHold::acquire()?;
    let trace_id = uuid_v4();
    let wire = Wire {
        input_wait_ms: 5_000,
        trace_id: Some(trace_id.clone()),
    };
    let mut invalidation = Value::Null;
    let mut spans_seen = Value::Null;
    let (overlap, released, launch) = thread::scope(|scope| {
        let launch = scope.spawn(|| reopen(lab, pid, &wire));
        let overlap = (|| -> Result<()> {
            let spans = eventually(
                "launch reached outer admission while the input lock is held",
                Duration::from_millis(2_500),
                || start_spans(lab, &trace_id),
                |rows| has(rows, "span_start"),
            )?;
            spans_seen = json!(spans);
            ensure!(
                !has(&spans, "span_end"),
                "the launch finished while the lock was held"
            );
            // This admitted mutation refuses on the stale list before its own input lock.
            let reply = lab.call(
                &object(&[
                    ("method", text("desktop_action")),
                    ("listId", text(&uuid_v4())),
                    ("itemId", text("i1")),
                    ("operation", text("open")),
                ]),
                OWNER,
                &Wire::default(),
            )?;
            invalidation = reply.clone();
            refused(&reply, "stale_observation")?;
            ensure!(
                !has(&start_spans(lab, &trace_id)?, "span_end"),
                "launch is still blocked when the intervening mutation returns"
            );
            Ok(())
        })();
        let released = hold.release();
        let launch = launch
            .join()
            .unwrap_or_else(|_| Err(anyhow::anyhow!("the concurrent launch panicked")));
        (overlap, released, launch)
    });
    let failures: Vec<String> = [
        overlap.err(),
        released.err(),
        launch.as_ref().err().map(|e| anyhow::anyhow!("{e:#}")),
    ]
    .into_iter()
    .flatten()
    .map(|error| format!("{error:#}"))
    .collect();
    if !failures.is_empty() {
        return Err(Aggregate::of(
            "Concurrent launch admission failed",
            failures,
        ));
    }
    let created = open_window(lab, pid)?;
    let result = created_wait(lab, pid, OWNER, title(&created["window"])?)?;
    Ok(json!({
        "traceId": trace_id,
        "startSpans": spans_seen,
        "invalidation": invalidation,
        "launch": launch?,
        "created": created,
        "result": result,
    }))
}

fn enroll(lab: &Lab, session: &'static str, sessions: &mut Vec<&'static str>) -> Result<()> {
    data(&lab.call(
        &object(&[("method", text("session_connected"))]),
        session,
        &Wire::default(),
    )?)?;
    sessions.push(session);
    Ok(())
}

fn scenario(
    lab: &mut Lab,
    expiry: bool,
    sessions: &mut Vec<&'static str>,
    cases: &mut Map<String, Value>,
) -> Result<()> {
    enroll(lab, OWNER, sessions)?;
    if !expiry {
        enroll(lab, PEER, sessions)?;
    }
    let fixture = lab.launch_fixture()?;
    let pid = pid_of(&fixture)?;
    let original = fixture["windows"][0]["windowId"]
        .as_i64()
        .context("the fixture launched without a window")?;
    let plain = Wire::default();

    if expiry {
        let launch = reopen(lab, pid, &plain)?;
        let created = open_window(lab, pid)?;
        let started = Instant::now();
        thread::sleep(Duration::from_millis(120_000));
        let result = created_wait(lab, pid, OWNER, title(&created["window"])?)?;
        cases.insert(
            "expiry".into(),
            json!({"launch": launch, "created": created, "elapsedMs": started.elapsed().as_secs_f64() * 1000.0, "result": result}),
        );
        return assert_timeout(&result, None);
    }

    let launch = reopen(lab, pid, &plain)?;
    let created = open_window(lab, pid)?;
    let new_title = title(&created["window"])?.to_owned();
    let peer_result = created_wait(lab, pid, PEER, &new_title)?;
    let owner_result = created_wait(lab, pid, OWNER, &new_title)?;
    let repeated = created_wait(lab, pid, OWNER, &new_title)?;
    cases.insert(
        "sessionIsolation".into(),
        json!({"launch": launch, "created": created, "peerResult": peer_result, "ownerResult": owner_result, "repeated": repeated}),
    );
    assert_timeout(&peer_result, None)?;
    let matched = &owner_result["conditions"][0]["detail"];
    ensure!(
        owner_result["matched"] == true,
        "the launching session's wait did not match"
    );
    ensure!(
        matched["since"] == "start_app",
        "since is {}",
        matched["since"]
    );
    ensure!(
        matched["surface"]["title"] == new_title.as_str(),
        "the wait matched another surface"
    );
    assert_timeout(&repeated, None)?;

    let existing = engine_window(&fixture_windows(lab, pid)?, original)?;
    let launch = reopen(lab, pid, &plain)?;
    let result = created_wait(lab, pid, OWNER, title(&existing)?)?;
    cases.insert(
        "reopenExisting".into(),
        json!({"launch": launch, "window": existing, "result": result}),
    );
    assert_timeout(&result, Some("start_app"))?;

    let launch = reopen(lab, pid, &plain)?;
    let created = open_window(lab, pid)?;
    let before_move = fixture_windows(lab, pid)?;
    let movable = engine_window(&before_move, original)?;
    let observation = before_move["observationId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .context("system_read returned no observation")?;
    ensure!(
        truthy(&movable["actionable"]) && truthy(&movable["movable"]),
        "the original window cannot be moved"
    );
    let x = movable["bounds"]["X"].as_f64().context("window has no X")? + 20.0;
    let y = movable["bounds"]["Y"].as_f64().context("window has no Y")?;
    let moved = data(&lab.call(
        &object(&[
            ("method", text("system_action")),
            ("observationId", text(observation)),
            ("action", text("move")),
            ("windowId", movable["id"].to_string()),
            ("x", number(x)),
            ("y", number(y)),
        ]),
        OWNER,
        &plain,
    )?)?;
    ensure!(
        moved["dispatched"] == true && moved["confirmed"] == true,
        "the move was not dispatched and confirmed"
    );
    let moved_fixture = eventually(
        "owned fixture confirms the intervening frame mutation",
        WAIT,
        || lab.read_state(),
        |state| {
            state["windows"].as_array().is_some_and(|rows| {
                rows.iter().any(|row| {
                    row["windowId"].as_i64() == Some(original)
                        && row["frame"]["x"]
                            .as_f64()
                            .is_some_and(|at| (at - x).abs() < 1.0)
                })
            })
        },
    )?;
    let result = created_wait(lab, pid, OWNER, title(&created["window"])?)?;
    cases.insert(
        "interveningMutation".into(),
        json!({"launch": launch, "created": created, "moved": moved, "movedFixture": moved_fixture, "result": result}),
    );
    assert_timeout(&result, None)?;

    let launch = reopen(lab, pid, &plain)?;
    let created = open_window(lab, pid)?;
    let missing = lab.artifact.join("NoSuchOwnedFixture.app");
    ensure!(!missing.exists(), "the missing application exists");
    let refusal = lab.call(
        &object(&[
            ("method", text("start_app")),
            (
                "app",
                text(missing.to_str().context("artifact path is not UTF-8")?),
            ),
        ]),
        OWNER,
        &plain,
    )?;
    refused(&refusal, "application_not_found")?;
    let result = created_wait(lab, pid, OWNER, title(&created["window"])?)?;
    cases.insert(
        "failedLaunch".into(),
        json!({"launch": launch, "created": created, "refused": refusal, "result": result}),
    );
    assert_timeout(&result, None)?;

    let concurrent = concurrent_admission(lab, pid)?;
    let result = concurrent["result"].clone();
    cases.insert("concurrentAdmission".into(), concurrent);
    assert_timeout(&result, None)?;

    let launch = reopen(lab, pid, &plain)?;
    let retired = lab.retire_fixture()?;
    let replacement = lab.launch_fixture()?;
    let new_pid = pid_of(&replacement)?;
    ensure!(
        new_pid != pid_of(&retired["state"])?,
        "the replacement reused the retired pid"
    );
    ensure!(
        replacement["launchedAt"].as_f64() > retired["state"]["launchedAt"].as_f64(),
        "the replacement did not launch later"
    );
    ensure!(
        replacement["executable"] == retired["state"]["executable"],
        "the replacement is another executable"
    );
    let first = replacement["windows"][0]["windowId"]
        .as_i64()
        .context("the replacement launched without a window")?;
    let window = engine_window(&fixture_windows(lab, new_pid)?, first)?;
    let result = created_wait(lab, new_pid, OWNER, title(&window)?)?;
    cases.insert(
        "identityReplacement".into(),
        json!({"launch": launch, "retired": retired, "replacement": replacement, "result": result}),
    );
    assert_timeout(&result, None)
}

fn execute(root: &Path, select_worker: Worker, expiry: bool) -> Result<()> {
    let (suite, run) = if expiry {
        ("rust-start-window-wait-expiry", "start-wait-expiry")
    } else {
        ("rust-start-window-wait", "rust-start-window-wait")
    };
    let root = root.canonicalize()?;
    let mut lab = lab::setup(&root, run, select_worker)?;
    let mut sessions = Vec::new();
    let mut cases = Map::new();
    let mut failures = Vec::new();
    if let Err(error) = scenario(&mut lab, expiry, &mut sessions, &mut cases) {
        failures.push(format!("{error:#}"));
    }
    for session in sessions {
        let left = lab
            .call(
                &object(&[("method", text("session_disconnected"))]),
                session,
                &Wire::default(),
            )
            .and_then(|reply| data(&reply));
        if let Err(error) = left {
            failures.push(format!("{error:#}"));
        }
    }
    let closed = lab.close().unwrap_or_else(|error| {
        failures.push(format!("{error:#}"));
        Value::Null
    });
    let written = fs::write(
        lab.artifact.join("result.json"),
        serde_json::to_string_pretty(&json!({
            "suite": suite,
            "ok": failures.is_empty(),
            "cases": cases,
            "errors": failures,
            // Readbacks the frozen runner did not record. Its keys above are unchanged.
            "nativeReadback": {"close": closed},
        }))?,
    );
    if !failures.is_empty() {
        bail!(
            "Launch-relative wait checks failed: {}",
            failures.join("; ")
        );
    }
    written?;
    println!("PASS {suite}; artifact {}", lab.artifact.display());
    Ok(())
}

/// The ordinary obligation: six launch-relative cases against the worker `select_worker`
/// resolves for `root`.
pub fn run(root: &Path, select_worker: Worker) -> Result<()> {
    execute(root, select_worker, false)
}

/// The explicit expiry obligation: the launch baseline no longer applies 120 s later.
pub fn run_expiry(root: &Path, select_worker: Worker) -> Result<()> {
    execute(root, select_worker, true)
}
