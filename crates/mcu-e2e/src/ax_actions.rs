use crate::ax_fixture::observe_ref;
use crate::ax_fixture::{Lab, refusal, row, success};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
pub(super) fn run(lab: &mut Lab) -> Result<Value> {
    let observation = lab.observe(120, 12)?;
    let initial = row(&observation, "batch.step-slider")?;
    ensure!(
        initial["role"] == "AXSlider"
            && initial["description"] == "Output volume"
            && initial["secure"] == false
            && initial["value"] == "0.75",
        "incorrect starting slider"
    );
    let mut actions = initial["actions"]
        .as_array()
        .context("missing slider actions")?
        .clone();
    actions.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
    ensure!(
        actions == [json!("AXDecrement"), json!("AXIncrement")],
        "incorrect slider actions"
    );
    ensure!(
        row(&observation, "batch.increment")?["actions"]
            .as_array()
            .is_some_and(|a| a.contains(&json!("AXPress"))),
        "button lacks AXPress"
    );
    let mut args = observe_ref(&observation, initial)?;
    args["action"] = json!("increment");
    let inc = success(&lab.tool("mcu_rust_ax_action", args.clone())?)?;
    ensure!(
        inc["action"] == "AXIncrement"
            && inc["dispatched"] == true
            && inc["requiresObservation"] == false
            && inc.pointer("/effect/kind") == Some(&json!("changed")),
        "increment did not dispatch and settle"
    );
    ensure!(
        row(&inc, "batch.step-slider")?["value"] == "0.8125",
        "incorrect increment successor value"
    );
    lab.app
        .wait(5000, |s| s["stepSlider"] == 0.8125, "fixture increment")?;
    let replay = refusal(&lab.tool("mcu_rust_ax_action", args)?, "stale_observation")?;
    ensure!(
        lab.app.read()?["stepSlider"] == 0.8125,
        "replayed increment altered fixture"
    );
    let mut args = observe_ref(&inc, row(&inc, "batch.step-slider")?)?;
    args["action"] = json!("decrement");
    let dec = success(&lab.tool("mcu_rust_ax_action", args)?)?;
    ensure!(
        dec["action"] == "AXDecrement"
            && dec["requiresObservation"] == false
            && dec.pointer("/effect/kind") == Some(&json!("changed"))
            && row(&dec, "batch.step-slider")?["value"] == "0.75",
        "incorrect decrement successor"
    );
    let state = lab
        .app
        .wait(5000, |s| s["stepSlider"] == 0.75, "fixture decrement")?;
    let events: Vec<_> = state["events"]
        .as_array()
        .context("missing fixture events")?
        .iter()
        .filter(|e| e["name"] == "step_slider")
        .map(|e| e["value"].clone())
        .collect();
    ensure!(
        events == [json!(0.8125), json!(0.75)] && state["active"] == false,
        "incorrect slider events or fixture stole focus"
    );
    lab.focus_kept()?;
    Ok(
        json!({"observation":observation,"incrementResult":inc,"decrementResult":dec,"replayText":replay}),
    )
}
