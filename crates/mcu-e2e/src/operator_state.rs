//! Three real server sessions exercise app-owned operator controls against an independent app.
use crate::{
    ax_app::{App, Fixture},
    ax_fixture::{front, observation, observe_ref, refusal, row, success, verify_focus},
    guest,
    mcp::Mcp,
    operator_host::{Host, Suite, operator_command, tool, trace},
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn status(client: &mut Mcp, target: &str) -> Result<Value> {
    success(&tool(
        client,
        "mcu_rust_operator_status",
        json!({"target_key":target}),
    )?)
}
fn end(client: &mut Mcp) -> Result<Value> {
    success(&tool(client, "mcu_rust_turn_ended", json!({}))?)
}
fn observe(client: &mut Mcp, target: &str) -> Result<Value> {
    tool(
        client,
        "mcu_rust_observe",
        json!({"app":target,"limit":80,"max_depth":10}),
    )
}
fn press(client: &mut Mcp, observed: &Value) -> Result<Value> {
    tool(
        client,
        "mcu_rust_press",
        observe_ref(observed, row(observed, "batch.increment")?)?,
    )
}
fn wait_count(app: &App, count: u32) -> Result<()> {
    app.wait(5000, |s| s["count"] == count, "fixture increment")?;
    Ok(())
}
fn scenario(
    host: &mut Host<'_>,
    app: &App,
    dir: &Path,
    records: &mut Vec<Value>,
    before: &(String, u32),
) -> Result<()> {
    let target = app.bundle;
    let mut a = host.connect("session-a", "operator-a", "server-a.stderr")?;
    let mut b = host.connect("session-b", "operator-b", "server-b.stderr")?;
    ensure!(
        status(&mut a, target)?["activeSessions"] == 1,
        "first active session was not A"
    );
    let both = status(&mut b, target)?;
    ensure!(both["activeSessions"] == 2, "expected two active sessions");
    records.push(json!({"step":"two sessions","status":both}));
    let observed = observation(&observe(&mut a, target)?)?;
    operator_command(dir, json!({"action":"pause"}))?;
    let paused_a = status(&mut a, target)?;
    let paused_b = status(&mut b, target)?;
    ensure!(
        paused_a["paused"] == true && paused_b["paused"] == true && paused_b["stoppedAll"] == false,
        "pause was not shared by A and B"
    );
    refusal(&observe(&mut a, target)?, "operator_paused")?;
    refusal(
        &tool(&mut a, "mcu_rust_screenshot", json!({"app":target}))?,
        "operator_paused",
    )?;
    refusal(&press(&mut a, &observed)?, "operator_paused")?;
    ensure!(
        app.read()?["count"] == 0,
        "paused press reached the fixture"
    );
    records.push(json!({"step":"pause shared","status":paused_b}));
    operator_command(dir, json!({"action":"resume"}))?;
    ensure!(
        status(&mut a, target)?["paused"] == false,
        "resume left A paused"
    );
    let resumed = success(&press(&mut a, &observed)?)?;
    wait_count(app, 1)?;
    operator_command(
        dir,
        json!({"action":"stop_target","key":target,"name":"Operator Target"}),
    )?;
    let stopped_a = status(&mut a, target)?;
    let stopped_b = status(&mut b, target)?;
    ensure!(
        stopped_a["targetStopped"] == true
            && stopped_b["targetStopped"] == true
            && stopped_b.pointer("/stoppedTargets/0/sessions")
                == Some(&json!(["session-a", "session-b"])),
        "stop_target did not identify the two existing sessions"
    );
    records.push(json!({"step":"target stopped for current sessions","status":stopped_b}));
    refusal(&press(&mut a, &resumed)?, "app_stopped_by_user")?;
    ensure!(
        app.read()?["count"] == 1,
        "stopped-target press reached the fixture"
    );
    for client in [&mut a, &mut b] {
        refusal(&observe(client, target)?, "app_stopped_by_user")?;
    }

    let mut c = host.connect("session-c", "operator-c", "server-c.stderr")?;
    let later = status(&mut c, target)?;
    ensure!(
        later["activeSessions"] == 3 && later["targetStopped"] == false,
        "target stop applied retroactively"
    );
    records.push(json!({"step":"later session allowed","status":later}));
    let observed = observation(&observe(&mut c, target)?)?;
    let successor = success(&press(&mut c, &observed)?)?;
    wait_count(app, 2)?;
    ensure!(
        end(&mut a)?["activeSessions"] == 2,
        "ending A changed other sessions"
    );
    ensure!(
        status(&mut b, target)?.pointer("/stoppedTargets/0/sessions")
            == Some(&json!(["session-b"])),
        "ending A changed B's target stop"
    );
    let ended_b = end(&mut b)?;
    ensure!(
        ended_b["activeSessions"] == 1 && ended_b["stoppedTargets"] == json!([]),
        "target-stop records survived B"
    );
    records.push(json!({"step":"turn end is session-scoped","status":ended_b}));
    operator_command(dir, json!({"action":"stop_all"}))?;
    let stopped = status(&mut c, target)?;
    ensure!(
        stopped["paused"] == true && stopped["stoppedAll"] == true,
        "stop_all was not visible to C"
    );
    refusal(&press(&mut c, &successor)?, "operator_paused")?;
    operator_command(dir, json!({"action":"resume"}))?;
    let resumed = status(&mut c, target)?;
    ensure!(
        resumed["paused"] == false && resumed["stoppedAll"] == false,
        "resume did not clear stop_all"
    );
    success(&press(&mut c, &successor)?)?;
    wait_count(app, 3)?;
    let ended_c = end(&mut c)?;
    ensure!(
        ended_c["activeSessions"] == 0 && app.read()?["active"] == false,
        "sessions or foreground fixture remained"
    );
    records.push(json!({"step":"stop all and cleanup","status":ended_c}));
    verify_focus(before)?;
    a.close()?;
    b.close()?;
    c.close()?;
    Ok(())
}
pub fn run(root: &Path, select_worker: fn(&Path) -> Result<PathBuf>) -> Result<()> {
    let suite = Suite::OperatorState;
    let dir = suite.workspace(root)?;
    let private = dir.join("private");
    let mut records = Vec::new();
    let result = (|| -> Result<Value> {
        let mut app = App::stage(root, &dir, Fixture::OperatorState)?;
        let before = front()?;
        app.open()?;
        let mut host = Host::start(root, &private, &select_worker(root)?, suite, "")?;
        scenario(&mut host, &app, &private, &mut records, &before)?;
        host.stop()?;
        app.stop()?;
        let events = trace(&private)?;
        for operation in ["engine.operator_status", "engine.turn_ended"] {
            ensure!(
                events.iter().any(|e| e["fields"]["operation"] == operation),
                "missing {operation} trace"
            );
        }
        let refused: Vec<_> = events
            .iter()
            .filter(|e| {
                e["event"] == "span_end"
                    && e["fields"]["outcome"] == "refused"
                    && matches!(
                        e["fields"]["operation"].as_str(),
                        Some("engine.observe" | "engine.capture" | "engine.press")
                    )
            })
            .collect();
        ensure!(
            refused.len() >= 6
                && refused
                    .iter()
                    .all(|e| ["elements", "pixels", "pngBytes", "successorElements"]
                        .iter()
                        .all(|k| e["fields"].get(*k).is_none())),
            "operator refusal trace missing or includes content counts"
        );
        Ok(
            json!({"outcome":"passed","hostExit":0,"records":records,"refusedNative":refused,"socketRemoved":!private.join("engine.sock").try_exists()?,"traceEvents":events.len()}),
        )
    })();
    let report = match &result {
        Ok(v) => v.clone(),
        Err(e) => json!({"outcome":"failed","records":records,"error":format!("{e:#}")}),
    };
    guest::publish(&dir, &report)?;
    println!("{}", json!({"directory":dir,"outcome":report["outcome"]}));
    result.map(|_| ())
}
