use crate::ax_fixture::observe_ref;
use crate::ax_fixture::{Lab, elements, id, refusal, row, success, text};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::time::Instant;
pub(super) fn run(lab: &mut Lab) -> Result<Value> {
    let mark = |lab: &Lab, step| lab.mark(step, "rust-press");
    let uuid = regex::Regex::new("^[0-9a-f-]{36}$")?;
    let observe = |lab: &mut Lab| lab.observe(120, 12);
    let tool = |lab: &mut Lab, d: &Value, e: &Value| lab.tool("mcu_rust_press", observe_ref(d, e)?);
    let count = |lab: &Lab, n: i32| lab.app.wait(5000, |s| s["count"] == n, "fixture count");
    mark(lab, "observing_for_press")?;
    let obs = observe(lab)?;
    ensure!(
        uuid.is_match(id(&obs, "observationId")?) && obs["expiresInMs"].as_f64() == Some(750.),
        "wrong observation identity or lifetime"
    );
    let inc = row(&obs, "batch.increment")?;
    ensure!(
        inc["role"] == "AXButton"
            && inc["title"] == "Increment"
            && ["width", "height"]
                .iter()
                .all(|k| inc["frame"][*k].as_f64().is_some_and(|n| n > 0.0)),
        "invalid Increment button"
    );
    let invalid = refusal(
        &lab.tool(
            "mcu_rust_press",
            json!({"observation_id":obs["observationId"],"element_id":"r999999"}),
        )?,
        "element_not_observed",
    )?;
    ensure!(lab.app.read()?["count"] == 0, "invalid control dispatched");
    let first = success(&tool(lab, &obs, inc)?)?;
    ensure!(
        first["dispatched"] == true
            && first["action"] == "AXPress"
            && first["requiresObservation"] == false
            && uuid.is_match(id(&first, "observationId")?)
            && first["expiresInMs"] == 750,
        "wrong first press contract"
    );
    ensure!(
        first["effect"]["kind"] == "changed"
            && first["effect"]["changedElements"]
                .as_u64()
                .is_some_and(|n| n > 0)
            && elements(&first)?.iter().any(|e| e["text"] == "Count: 1"),
        "missing first successor effect"
    );
    ensure!(
        count(lab, 1)?["active"] == false,
        "fixture activated after press"
    );
    let replay = refusal(&tool(lab, &obs, inc)?, "stale_observation")?;
    std::thread::sleep(std::time::Duration::from_millis(200));
    ensure!(
        lab.app.read()?["count"] == 1,
        "replay delivered a second press"
    );
    let next = row(&first, "batch.increment")?;
    ensure!(
        id(next, "id")? == id(inc, "id")?,
        "retained button was renumbered"
    );
    let chain = success(&tool(lab, &first, next)?)?;
    ensure!(
        chain["requiresObservation"] == false
            && chain["effect"]["kind"] == "changed"
            && elements(&chain)?.iter().any(|e| e["text"] == "Count: 2"),
        "missing Count: 2 successor"
    );
    count(lab, 2)?;
    mark(lab, "observing_for_expiry")?;
    let exp = observe(lab)?;
    let button = row(&exp, "batch.increment")?;
    let ttl = exp["expiresInMs"].as_f64().context("missing expiration")?;
    std::thread::sleep(std::time::Duration::from_millis(ttl as u64 + 75));
    mark(lab, "pressing_expired_observation")?;
    let expired = refusal(&tool(lab, &exp, button)?, "stale_observation")?;
    mark(lab, "expired_observation_refused")?;
    ensure!(lab.app.read()?["count"] == 2, "expired press delivered");
    mark(lab, "observing_for_concurrent_press")?;
    let race = observe(lab)?;
    let button = row(&race, "batch.increment")?;
    let args = observe_ref(&race, button)?;
    let replies = lab.peer()?.concurrent_tools("mcu_rust_press", args)?;
    let mut outcomes = Vec::new();
    for reply in &replies {
        let mut outcome = json!({"text":text(reply)?});
        if let Some(flag) = reply.get("isError") {
            ensure!(flag.is_boolean(), "invalid concurrent tool error flag");
            outcome["isError"] = flag.clone();
        }
        outcomes.push(outcome);
    }
    ensure!(
        outcomes.iter().filter(|r| r["isError"] != true).count() == 1
            && outcomes
                .iter()
                .filter(|r| r["isError"] == true
                    && r["text"].as_str().is_some_and(
                        |s| s.contains("stale_observation") || s.contains("action_busy")
                    ))
                .count()
                == 1,
        "concurrent presses must yield exactly one dispatch"
    );
    let state = count(lab, 3)?;
    refusal(&tool(lab, &race, button)?, "stale_observation")?;
    ensure!(
        lab.app.read()?["count"] == 3
            && state["events"]
                .as_array()
                .context("missing events")?
                .iter()
                .filter(|e| e["name"] == "increment")
                .count()
                == 3,
        "concurrent replay changed count or event log"
    );
    mark(lab, "concurrent_press_guarded")?;
    let initial = observe(lab)?;
    let button = row(&initial, "batch.open-panel")?;
    let start = Instant::now();
    let reply = tool(lab, &initial, button)?;
    let wall = start.elapsed().as_millis() as u64;
    let delayed = success(&reply)?;
    ensure!(
        delayed["effect"]["kind"] == "changed"
            && delayed["effect"]["settled"] == true
            && delayed["effect"]["settleMs"]
                .as_f64()
                .is_some_and(|n| n >= 500.0)
            && (500..2000).contains(&wall),
        "delayed panel did not settle in its time window: {wall} ms"
    );
    success(&tool(lab, &delayed, row(&delayed, "batch.close-panel")?)?)?;
    lab.app
        .wait(5000, |s| s["panelOpen"] == false, "closing delayed panel")?;
    mark(lab, "delayed_panel_successor_completed")?;
    let before = observe(lab)?;
    let open = row(&before, "batch.open-now")?;
    let opened = success(&tool(lab, &before, open)?)?;
    ensure!(
        opened["effect"]["kind"] == "changed"
            && elements(&opened)?
                .iter()
                .any(|e| e["role"] == "AXWindow" && e["title"] == "Batch Panel")
            && id(row(&opened, "batch.open-now")?, "id")? == id(open, "id")?,
        "immediate panel lost its window or main control identity"
    );
    let close = row(&opened, "batch.close-panel")?;
    lab.app
        .wait(5000, |s| s["panelOpen"] == true, "opening immediate panel")?;
    let closed = success(&tool(lab, &opened, close)?)?;
    ensure!(
        closed["effect"]["kind"] == "changed"
            && !elements(&closed)?
                .iter()
                .any(|e| e["title"] == "Batch Panel"),
        "closed panel retained in successor"
    );
    lab.app
        .wait(5000, |s| s["panelOpen"] == false, "closing immediate panel")?;
    mark(lab, "multi_window_successor_completed")?;
    lab.focus_kept()?;
    Ok(
        json!({"observation":obs,"result":first,"chainedResult":chain,"openPanelResult":opened,"closePanelResult":closed,"delayedPanelResult":delayed,"delayedPanelElapsedMs":wall,"invalidText":invalid,"replayText":replay,"expiredText":expired,"concurrentOutcomes":outcomes}),
    )
}
