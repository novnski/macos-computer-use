//! Wheel routing: calibrated direction, exact background window routing, foreground ownership
//! and restoration, refusal before dispatch, and cancellation without replay.
mod fixture;
mod host;
mod scene;

use crate::{
    ax_app::checked,
    ax_fixture::{front, span},
    guest,
    operator_host::{tool, trace},
};
use anyhow::{Context, Result, ensure};
use fixture::{Fixture, count};
use host::Host;
use scene::{Scene, wheels};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::{Duration, Instant},
};

const SUITE: &str = "rust-scroll-routing";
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
    ensure!(
        host.pid() > 0 && fixture.pid > 0 && user.1 > 0,
        "missing host, fixture or user process"
    );
    checked(Command::new("/usr/bin/open").args(["-b", &user.0]))?;
    eventually(
        "stable user foreground before scroll routing",
        10_000,
        || Ok((front()?.1 == user.1).then_some(())),
    )?;
    let mut scene = Scene {
        pointer: fixture.read()?["hardwarePointer"].clone(),
        peer: &mut peer,
        fixture,
        host: &host,
        user,
    };
    scene.background(records)?;
    scene.repaired(records)?;
    scene.unrepairable(records)?;
    scene.foreground(records)?;
    scene.cancelled(records)?;
    // The next reply on this session must be the turn end. A reply to the cancelled scroll here
    // means the scroll finished before its cancellation.
    let ended = tool(&mut peer, "mcu_rust_turn_ended", json!({}))
        .context("turn end after the cancelled scroll, or a reply to the cancelled request")?;
    peer.close()?;
    let exit = host.stop()?;
    let socket_removed = !private.join("engine.sock").try_exists()?;
    ensure!(
        exit == 0 && socket_removed,
        "scroll-routing host exit {exit}, socket removed: {socket_removed}"
    );
    // No product process is left. The fixture publishes its state every 20 ms, so after a few
    // of those intervals the file holds what the cancelled scroll finally did.
    thread::sleep(Duration::from_millis(100));
    let settled = fixture.read()?;
    ensure!(
        wheels(&settled).len() == 1 && count(&settled, "bar_set") == 0,
        "the cancelled scroll was sent again or repaired after its cancellation"
    );
    Ok(json!({
        "hostExit":exit,
        "socketRemoved":socket_removed,
        "hostPid":host.pid(),
        "turnEnded":{"isError":ended["isError"]},
        "settled":{
            "wheels":1,
            "scrollBarWrites":0,
            "contentMoves":count(&settled, "content_scroll"),
            "scrollX":settled["scrollX"],
            "scrollY":settled["scrollY"],
            "hardwarePointer":settled["hardwarePointer"],
        },
    }))
}

/// The host's own spans, in order: eight delivered background scrolls, three refusals before
/// dispatch, the foreground scroll, then the cancelled one with an unknown outcome.
fn trace_readback(private: &Path) -> Result<Value> {
    let host = trace(private)?;
    let scrolls: Vec<&Value> = host.iter().filter(|e| span(e, "engine.scroll")).collect();
    let outcomes: Vec<&str> = scrolls
        .iter()
        .map(|e| e["fields"]["outcome"].as_str().unwrap_or(""))
        .collect();
    let expected = [
        &["success"; 8][..],
        &["refused"; 3],
        &["success"],
        &["unknown"],
    ]
    .concat();
    ensure!(
        outcomes == expected
            && scrolls
                .last()
                .is_some_and(|e| e["fields"]["errorCode"] == "dispatched_action_outcome_unknown"),
        "unexpected engine.scroll trace: {:?}",
        scrolls.iter().map(|e| &e["fields"]).collect::<Vec<_>>()
    );
    let server: Vec<Value> = fs::read_to_string(private.join("server-trace.jsonl"))?
        .lines()
        .filter(|line| !line.is_empty())
        .map(serde_json::from_str)
        .collect::<serde_json::Result<_>>()?;
    Ok(json!({
        "hostEvents":host.len(),
        "serverEvents":server.len(),
        "scroll":scrolls.iter().map(|e| &e["fields"]).collect::<Vec<_>>(),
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
pub fn run(root: &Path, select_worker: fn(&Path) -> Result<PathBuf>) -> Result<()> {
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
