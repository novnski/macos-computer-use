use crate::ax_fixture::{Lab, elements, refusal, row};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::time::Instant;
pub(super) fn run(lab: &mut Lab) -> Result<Value> {
    let normal = lab.observe(50, 32)?;
    let rows = elements(&normal)?;
    ensure!(
        normal["app"]["pid"] == lab.app.pid && normal["app"]["active"] == false,
        "wrong app in cycle observation"
    );
    ensure!(
        rows.iter()
            .filter(|e| e["identifier"] == "rust.read-budget.cycle")
            .count()
            == 1
            && rows.len() < 20
            && normal["truncated"] == false
            && normal["elapsedMs"].as_f64().is_some_and(|t| t < 3000.0),
        "cycle observation exceeded limits"
    );
    lab.app.mode("slow")?;
    let start = Instant::now();
    let slow = lab.observe(50, 32)?;
    let slow_ms = start.elapsed().as_millis() as u64;
    row(&slow, "rust.read-budget.slow")?;
    ensure!(
        slow.get("appUnresponsive").is_none() && slow_ms < 5000,
        "slow readable element reported unresponsive or exceeded five seconds"
    );
    lab.app.mode("partial")?;
    let start = Instant::now();
    let partial = lab.observe(50, 32)?;
    let partial_ms = start.elapsed().as_millis() as u64;
    ensure!(
        partial["appUnresponsive"] == json!({"timedOutReads":3,"stopped":true})
            && partial["truncated"] == true,
        "missing partial traversal readback"
    );
    row(&partial, "rust.read-budget.cycle")?;
    ensure!(
        !elements(&partial)?.iter().any(|e| e["identifier"]
            .as_str()
            .is_some_and(|s| s.starts_with("rust.read-budget.hung")))
            && partial_ms < 9000,
        "hung elements leaked or partial traversal exceeded nine seconds"
    );
    lab.app.signal(libc::SIGSTOP)?;
    let start = Instant::now();
    let stopped = lab.observe_raw(50, 32);
    let stopped_ms = start.elapsed().as_millis() as u64;
    lab.app.signal(libc::SIGCONT)?;
    let error = refusal(&stopped?, "app_unresponsive")?;
    ensure!(
        stopped_ms < 18000,
        "stopped fixture exceeded eighteen seconds"
    );
    lab.focus_kept()?;
    Ok(
        json!({"observation":normal,"scenarios":{"slow":{"wallMs":slow_ms,"observation":slow},"partial":{"wallMs":partial_ms,"observation":partial},"stopped":{"wallMs":stopped_ms,"error":error}}}),
    )
}
