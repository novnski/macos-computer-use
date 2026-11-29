//! Slider drags: verified mouse movement or one retained AXValue repair, never a replay.
mod fixture;
mod host;

use crate::{
    ax_app::checked,
    ax_fixture::{front, id, observation, row, span, success, verify_focus},
    guest,
    mcp::Mcp,
    operator_host::{tool, trace},
};
use anyhow::{Context, Result, bail, ensure};
use fixture::{BUNDLE, Fixture, count, events};
use host::Host;
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

const SUITE: &str = "rust-drag-slider";
/// Outside the client's sequential request IDs. A cancelled ID stays retired for the session.
const CANCELLED_ID: u64 = 1_000_000;

fn eventually<T>(label: &str, ms: u64, mut read: impl FnMut() -> Result<Option<T>>) -> Result<T> {
    let end = Instant::now() + Duration::from_millis(ms);
    loop {
        if let Some(value) = read()? {
            return Ok(value);
        }
        ensure!(Instant::now() < end, "timed out waiting for {label}");
        thread::sleep(Duration::from_millis(25));
    }
}

fn clear(fixture: &Fixture) -> Result<()> {
    let generation = fixture.read()?["clearGeneration"]
        .as_i64()
        .context("fixture reported no clear generation")?;
    fixture.command("clear\n")?;
    fixture.wait("clear slider events", |s| {
        s["clearGeneration"]
            .as_i64()
            .is_some_and(|g| g > generation)
            && s["events"].as_array().is_some_and(Vec::is_empty)
    })?;
    Ok(())
}

fn set_mode(fixture: &Fixture, mode: &str) -> Result<()> {
    fixture.command(&format!("slider-mode {mode}\n"))?;
    fixture.wait(&format!("slider mode {mode}"), |s| s["sliderMode"] == mode)?;
    Ok(())
}

/// A fresh observation and a path along the slider that stays 20 points inside each end.
fn drag_arguments(peer: &mut Mcp, count: usize) -> Result<Value> {
    let observed = observation(&tool(
        peer,
        "mcu_rust_observe",
        json!({"app":BUNDLE,"limit":100,"max_depth":12}),
    )?)?;
    let frame = &row(&observed, "rust.drag.slider")?["frame"];
    let number = |key: &str| {
        frame[key]
            .as_f64()
            .with_context(|| format!("slider frame has no {key}"))
    };
    let (x, width) = (number("x")?, number("width")?);
    let y = number("y")? + number("height")? / 2.0;
    let points: Vec<Value> = if count == 2 {
        vec![
            json!({"x":x + 20.0,"y":y}),
            json!({"x":x + width - 20.0,"y":y}),
        ]
    } else {
        (0..count)
            .map(|i| json!({"x":x + 20.0 + (i % 2) as f64 * (width - 40.0),"y":y}))
            .collect()
    };
    Ok(json!({"observation_id":id(&observed, "observationId")?,"points":points}))
}

/// The engine's report and the fixture's own record must agree on what moved the slider.
fn check_mode(mode: &str, drag: &Value, state: &Value) -> Result<()> {
    let sets = count(state, "slider_set");
    let value = state["sliderValue"]
        .as_f64()
        .context("fixture reported no slider value")?;
    let mouse = drag["route"] == "mouse_events" && drag["fallbackApplied"] == false && sets == 0;
    let expected = match mode {
        // Mouse events moved the slider. No AX write reached it.
        "normal" => mouse && value > 0.8 && drag["mouseEventsIgnored"] == false,
        // The app ignored the mouse events, so exactly one AX write repaired the value.
        "ignored" => {
            drag["route"] == "slider_value"
                && drag["mouseEventsIgnored"] == true
                && drag["fallbackApplied"] == true
                && sets == 1
                && value > 0.8
                && events(state).any(|e| {
                    e["kind"] == "slider_set"
                        && e["mode"] == "ignored"
                        && e["value"].as_f64().is_some_and(|v| v > 0.8)
                })
        }
        // The slider refuses AX writes, so the repair is not attempted.
        "unsettable" => {
            mouse && drag["mouseEventsIgnored"] == true && drag.get("fallbackError").is_none()
        }
        // The slider was replaced during the drag, so the repair is refused, not replayed.
        "changed" => {
            mouse
                && drag["mouseEventsIgnored"] == true
                && drag["fallbackError"] == "slider_changed"
                && count(state, "slider_replaced") >= 1
        }
        _ => bail!("unknown slider mode {mode}"),
    };
    ensure!(
        expected,
        "{mode}: unexpected slider effect {drag} with {sets} AX writes and fixture value {value}"
    );
    Ok(())
}

fn scenario(
    peer: &mut Mcp,
    fixture: &Fixture,
    user: &(String, u32),
    records: &mut Vec<Value>,
) -> Result<Value> {
    for mode in ["normal", "ignored", "unsettable", "changed"] {
        clear(fixture)?;
        set_mode(fixture, mode)?;
        let arguments = drag_arguments(peer, 2)?;
        let result = success(&tool(peer, "mcu_rust_drag", arguments)?)?;
        let state = fixture.read()?;
        check_mode(mode, &result["drag"], &state)?;
        verify_focus(user).with_context(|| format!("Rust drag slider {mode}"))?;
        records.push(json!({"mode":mode,"result":result,"state":state}));
    }

    clear(fixture)?;
    set_mode(fixture, "ignored")?;
    let arguments = drag_arguments(peer, 20)?;
    // Submitted without reading: the reply to a cancelled request is suppressed by the server.
    peer.send(json!({"jsonrpc":"2.0","id":CANCELLED_ID,"method":"tools/call","params":{"name":"mcu_rust_drag","arguments":arguments}}))?;
    fixture.wait("cancelled slider move", |s| count(s, "slider_move") > 0)?;
    peer.send(json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":CANCELLED_ID,"reason":"rust-drag-slider cancellation"}}))?;
    let cancelled = fixture.wait("cancelled slider release", |s| count(s, "slider_up") > 0)?;
    ensure!(
        count(&cancelled, "slider_set") == 0,
        "cancelled drag repaired the slider"
    );
    verify_focus(user).context("cancelled Rust drag slider")?;
    records.push(json!({"cancelled":cancelled}));

    // The next reply on this session must be the turn end. A reply to the cancelled drag here
    // means the drag finished before its cancellation.
    tool(peer, "mcu_rust_turn_ended", json!({}))
        .context("turn end after the cancelled drag, or a reply to the cancelled request")
}

/// Fixture launch through host exit. Dropping the host or the server on an error stops it.
fn session(
    root: &Path,
    private: &Path,
    worker: &Path,
    fixture: &mut Fixture,
    user: &(String, u32),
    records: &mut Vec<Value>,
) -> Result<Value> {
    fixture.open()?;
    let mut host = Host::start(root, private, worker)?;
    let mut peer = host.connect(root)?;
    checked(Command::new("/usr/bin/open").args(["-b", &user.0]))?;
    eventually("stable user foreground", 10_000, || {
        Ok((front()?.1 == user.1).then_some(()))
    })?;
    let ended = scenario(&mut peer, fixture, user, records)?;
    peer.close()?;
    let exit = host.stop()?;
    ensure!(exit == 0, "slider host exit {exit}");
    // No product process is left. The fixture publishes its state every 20 ms, so after a few
    // of those intervals the file holds the slider's final state.
    thread::sleep(Duration::from_millis(100));
    let settled = fixture.read()?;
    ensure!(
        count(&settled, "slider_set") == 0 && settled["sliderValue"] == 0.5,
        "the cancelled drag changed the slider after its release"
    );
    Ok(json!({
        "hostExit":exit,
        "turnEnded":{"isError":ended["isError"]},
        "settled":{
            "sliderValue":settled["sliderValue"],
            "sliderSets":0,
            "sliderMoves":count(&settled, "slider_move"),
            "sliderUps":count(&settled, "slider_up"),
            "hardwarePointer":settled["hardwarePointer"],
        },
        "socketRemoved":!private.join("engine.sock").try_exists()?,
    }))
}

/// The host's own spans: four completed drags, then the cancelled one with an unknown outcome.
fn trace_readback(private: &Path) -> Result<Value> {
    let host = trace(private)?;
    let drags: Vec<&Value> = host.iter().filter(|e| span(e, "engine.drag")).collect();
    let outcomes: Vec<&Value> = drags.iter().map(|e| &e["fields"]["outcome"]).collect();
    ensure!(
        outcomes.len() == 5
            && outcomes[..4].iter().all(|o| *o == "success")
            && *outcomes[4] == "unknown"
            && drags[4]["fields"]["errorCode"] == "dispatched_action_outcome_unknown",
        "unexpected engine.drag trace: {:?}",
        drags.iter().map(|e| &e["fields"]).collect::<Vec<_>>()
    );
    // Every drag used its own fresh observation.
    let observed = host
        .iter()
        .filter(|e| span(e, "engine.observe") && e["fields"]["outcome"] == "success")
        .count();
    ensure!(
        observed >= 5,
        "host trace holds {observed} slider observations"
    );
    let server: Vec<Value> = fs::read_to_string(private.join("server-trace.jsonl"))?
        .lines()
        .filter(|line| !line.is_empty())
        .map(serde_json::from_str)
        .collect::<serde_json::Result<_>>()?;
    Ok(json!({
        "hostEvents":host.len(),
        "serverEvents":server.len(),
        "drag":drags.iter().map(|e| &e["fields"]).collect::<Vec<_>>(),
        "turnEnded":host.iter().find(|e| span(e, "engine.turn_ended")).map(|e| &e["fields"]),
        "cancelObservedByServer":server.iter().any(|e| e["event"] == "mcp_progress_cancel_observed"),
    }))
}

fn verify(
    root: &Path,
    dir: &Path,
    select_worker: fn(&Path) -> Result<PathBuf>,
    records: &mut Vec<Value>,
) -> Result<Value> {
    let private = host::private_directory(dir)?;
    let mut fixture = Fixture::stage(root, dir)?;
    let worker = select_worker(root)?;
    let user = front()?;
    let outcome = session(root, &private, &worker, &mut fixture, &user, records);
    let stopped = fixture.stop();
    // The foreground goes back to the user whether the scenario passed or failed.
    let restored = if user.0.is_empty() {
        Ok(String::new())
    } else {
        checked(Command::new("/usr/bin/open").args(["-b", &user.0]))
    };
    let mut report = outcome?;
    stopped?;
    restored?;
    for name in ["host.stderr", "server.stderr"] {
        ensure!(
            fs::metadata(private.join(name))?.len() == 0,
            "{name} was not quiet"
        );
    }
    report["trace"] = trace_readback(&private)?;
    report["outcome"] = json!("passed");
    report["userFront"] = json!({"bundleId":user.0,"pid":user.1});
    report["fixturePid"] = json!(fixture.pid);
    report["records"] = json!(records);
    Ok(report)
}

/// Run against the worker that the caller's build verification selects.
pub fn run_with_worker(root: &Path, select_worker: fn(&Path) -> Result<PathBuf>) -> Result<()> {
    guest::require_vm(SUITE)?;
    let dir = guest::artifact_dir(root, SUITE)?;
    let mut records = Vec::new();
    let result = verify(root, &dir, select_worker, &mut records);
    let report = match &result {
        Ok(report) => report.clone(),
        Err(e) => json!({"outcome":"failed","records":records,"error":format!("{e:#}")}),
    };
    guest::publish(&dir, &report)?;
    println!(
        "{SUITE} {}: {}",
        report["outcome"].as_str().unwrap_or("failed"),
        dir.display()
    );
    result.map(|_| ())
}
