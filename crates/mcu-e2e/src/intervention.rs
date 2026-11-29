//! Input that another process delivers to the observed app makes the observation stale:
//! refused during the quiet period, refused again until a new observation, then accepted once.
//! Guest only. A separately compiled helper posts the input; the runner never does.
mod lab;

use crate::{
    ax_fixture::{observation, refusal, span, success},
    guest,
};
use anyhow::{Context, Result, ensure};
use lab::{BUNDLE_ID, Lab};
use serde_json::{Map, Value, json};
use std::{
    path::Path,
    thread,
    time::{Duration, Instant},
};

const WINDOW: Duration = Duration::from_millis(5_000);

fn observe(lab: &mut Lab) -> Result<Value> {
    observation(&lab.tool(
        "mcu_rust_observe",
        json!({"app": BUNDLE_ID, "limit": 80, "max_depth": 10}),
    )?)
}

/// Press the fixture's increment button as `observed` saw it. Never retried.
fn press(lab: &mut Lab, observed: &Value) -> Result<Value> {
    let button = observed["elements"]
        .as_array()
        .and_then(|rows| {
            rows.iter()
                .find(|row| row["identifier"] == "batch.increment")
        })
        .context("the increment button was not observed")?;
    lab.tool(
        "mcu_rust_press",
        json!({"observation_id": observed["observationId"], "element_id": button["id"]}),
    )
}

fn count(lab: &Lab) -> Result<Option<i64>> {
    Ok(lab.state()?["count"].as_i64())
}

fn scenario(lab: &mut Lab, report: &mut Map<String, Value>) -> Result<()> {
    let initial = observe(lab)?;
    report.insert("initial".into(), initial.clone());
    let before = &initial["intervention"];
    ensure!(
        initial["app"]["pid"].as_i64() == Some(i64::from(lab.pid)),
        "the observation is of another process"
    );
    ensure!(
        initial["app"]["active"] == false,
        "the fixture is active before any input"
    );
    ensure!(
        before["available"] == true
            && before["requiresRequery"] == false
            && before["lastSource"] == "none",
        "unexpected initial intervention state: {before}"
    );

    lab.external_input()?;
    let deadline = Instant::now() + WINDOW;
    let mut during = observe(lab)?;
    while during["intervention"]["lastSource"] != "external_process" {
        ensure!(
            Instant::now() < deadline,
            "the external input was not attributed in time: {}",
            during["intervention"]
        );
        thread::sleep(Duration::from_millis(25));
        during = observe(lab)?;
    }
    report.insert("duringQuiet".into(), during.clone());
    let quiet = &during["intervention"];
    ensure!(
        quiet["generation"] != before["generation"],
        "the intervention generation did not change"
    );
    ensure!(
        quiet["requiresRequery"] == true,
        "the input did not require a new observation"
    );
    let remaining = quiet["quietRemainingMs"]
        .as_f64()
        .filter(|ms| *ms > 0.0)
        .context("no quiet period remains after the input")?;

    let active = press(lab, &during)?;
    report.insert(
        "activeRefusal".into(),
        json!(refusal(&active, "user_interaction_active")?),
    );
    ensure!(count(lab)? == Some(0), "quiet-period refusal sent nothing");

    thread::sleep(Duration::from_secs_f64((remaining + 150.0) / 1000.0));
    let requery = press(lab, &during)?;
    report.insert(
        "requeryRefusal".into(),
        json!(refusal(&requery, "user_intervention_requires_observation")?),
    );
    ensure!(count(lab)? == Some(0), "stale generation sent nothing");

    let fresh = observe(lab)?;
    report.insert("fresh".into(), fresh.clone());
    let after = &fresh["intervention"];
    ensure!(
        after["available"] == true
            && after["requiresRequery"] == false
            && after["quietRemainingMs"].as_f64() == Some(0.0),
        "the new observation is not clear: {after}"
    );
    let pressed = press(lab, &fresh)?;
    report.insert("pressResult".into(), success(&pressed)?);
    let deadline = Instant::now() + WINDOW;
    loop {
        let delivered = count(lab)?;
        if delivered == Some(1) {
            break;
        }
        ensure!(
            Instant::now() < deadline,
            "the fixture count is {delivered:?}, expected exactly 1"
        );
        thread::sleep(Duration::from_millis(25));
    }
    ensure!(lab.state()?["active"] == false, "the fixture became active");
    lab.focus_kept()
}

/// Run the suite against the built probe server in `root`.
pub fn run(root: &Path) -> Result<()> {
    let mut lab = Lab::start(root)?;
    let mut report = Map::new();
    let outcome = scenario(&mut lab, &mut report);
    let closed = lab.close();
    let verdict = (|| -> Result<()> {
        match (outcome, closed) {
            (Err(error), Err(cleanup)) => {
                anyhow::bail!("{error:#}; cleanup also failed: {cleanup:#}")
            }
            (Err(error), _) | (_, Err(error)) => return Err(error),
            (Ok(()), Ok(())) => {}
        }
        let trace = lab.trace()?;
        let presses: Vec<&Value> = trace
            .iter()
            .filter(|event| span(event, "engine.press"))
            .collect();
        let refused = presses
            .iter()
            .filter(|event| event["fields"]["outcome"] == "refused")
            .count();
        ensure!(
            presses.len() == 3 && refused == 2,
            "expected three press spans with two refusals, found {} with {refused}",
            presses.len()
        );
        report.insert("fixture".into(), lab.state()?);
        report.insert("actionSpans".into(), json!(presses));
        report.insert("traceEvents".into(), json!(trace.len()));
        Ok(())
    })();
    match verdict {
        Ok(()) => {
            report.insert("outcome".into(), json!("passed"));
            report.insert(
                "evidence".into(),
                json!("OS-delivered input from a separate process; physical hardware was not exercised"),
            );
            guest::publish(&lab.dir, &Value::Object(report))?;
            println!("rust intervention passed: {}", lab.dir.display());
            Ok(())
        }
        Err(error) => {
            report.insert("outcome".into(), json!("failed"));
            report.insert("error".into(), json!(format!("{error:#}")));
            guest::publish(&lab.dir, &Value::Object(report))?;
            Err(error)
        }
    }
}
