// A no-effect result from a Qt app names the next route (docs/features/tool-loop.md, section 11t).
// Hint only: this changes no outcome, authority or dispatch, and nothing here retries. A result
// marked non-replayable keeps its own guidance, so the hint can never invite a replay.
fn contract_qt_route_hint(
    app: &RunningApplication,
    stored: Option<&StoredObservation>,
    wire: &serde_json::Value,
    data: &mut serde_json::Value,
) {
    let operation = if wire["method"] == "compatibility_action" {
        wire["operation"]["kind"].as_str()
    } else {
        wire["method"].as_str()
    };
    if !matches!(
        operation,
        Some("click" | "press" | "key" | "press_key" | "scroll" | "secondary_action" | "type_text")
    ) || data["dispatched"] != true
        || data["replay"] == false
        || data["lateAction"].is_object()
        || data.get("foregroundLease").is_some()
        || !matches!(
            data["effect"]["kind"].as_str(),
            Some("no_visible_change" | "unknown")
        )
        || !native::is_qt_app(app)
    {
        return;
    }
    let pressed = (data["action"] == "AXPress")
        .then(|| {
            wire["target"]["elementId"]
                .as_str()
                .or_else(|| wire["elementId"].as_str())
        })
        .flatten()
        .and_then(|id| stored?.elements.iter().find(|row| row.id == id)?.frame);
    let name = &app.name;
    let hint = if let Some(frame) = pressed {
        format!(
            "{name} is a Qt app, and Qt controls often accept AXPress without acting: if a fresh look shows this should have changed something and did not, try one coordinate click at the element's center (x {}, y {}).",
            (frame.x + frame.width / 2.0).round() as i64,
            (frame.y + frame.height / 2.0).round() as i64,
        )
    } else {
        format!(
            "{name} is a Qt app, which reports few changes to accessibility (a list's selection often not): look at a screenshot before you retry."
        )
    };
    data["message"] = serde_json::json!(match data["message"].as_str() {
        Some(message) if !message.is_empty() => format!("{message} {hint}"),
        _ => hint,
    });
}
