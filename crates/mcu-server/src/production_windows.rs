use serde_json::{Value, json};

use super::production_errors::PublicError;

/// A window or launch read that issued no authority says why, in codes and counts. The input was
/// valid and nothing was sent, so reading again later is not a replay.
pub fn read_withheld(state: &Value) -> PublicError {
    let intervention = &state["intervention"];
    let quiet = intervention["quietRemainingMs"].as_u64().unwrap_or(0);
    let (code, message) = if intervention["available"] != true {
        (
            "intervention_monitor_unavailable",
            "The app's input monitor is unavailable; nothing was sent. Restore Accessibility \
             access, then try again."
                .to_string(),
        )
    } else if quiet > 0 {
        (
            "user_interaction_active",
            format!(
                "Input reached this app; nothing was sent. Wait at least {quiet} ms, then try again."
            ),
        )
    } else if intervention["requiresRequery"] == true {
        (
            "user_intervention_requires_observation",
            "Input reached this app during the read; nothing was sent. Try again.".to_string(),
        )
    } else {
        (
            "observation_incomplete",
            "This app's window list could not be read completely; nothing was sent. Inspect the \
             app before deciding what to do."
                .to_string(),
        )
    };
    let mut details = json!({
        "delivery": "not_delivered",
        "truncated": state["truncated"],
        "monitorAvailable": intervention["available"],
        "requiresRequery": intervention["requiresRequery"],
        "quietRemainingMs": quiet,
        "lastSource": intervention["lastSource"],
        "windowCount": state["windows"].as_array().map_or(0, Vec::len),
    });
    if let Some(gap) = state.get("readDiagnostic") {
        details["readDiagnostic"] = gap.clone();
    }
    PublicError {
        code: code.into(),
        message,
        details,
    }
}

/// Preserve internal engine codes and expose the exact public window refusal.
pub fn action_error(mut error: PublicError) -> PublicError {
    if error.code == "unsupported_action" && error.details["windowCapability"] == "resize" {
        error.code = "window_not_resizable".into();
        return error;
    }
    let (code, message) = match (error.code.as_str(), error.details["windowRefusal"].as_str()) {
        ("invalid_input", Some("frame_offscreen")) => (
            "frame_offscreen",
            "The requested frame would leave too little of the window visible. Nothing was sent.",
        ),
        ("invalid_input", Some("display_not_found")) => (
            "display_not_found",
            "The requested display is unavailable. Nothing was sent.",
        ),
        ("unsupported_action", Some("window_minimized")) => (
            "window_minimized",
            "The target window is minimized. Nothing was sent.",
        ),
        ("unsupported_action", Some("window_full_screen")) => (
            "window_full_screen",
            "The target window is in full screen. Nothing was sent.",
        ),
        ("unsupported_action", Some("full_screen_unsupported")) => (
            "full_screen_unsupported",
            "The target window does not support full screen through Accessibility. Nothing was sent.",
        ),
        ("unsupported_action", Some("space_switch_not_allowed")) => (
            "space_switch_not_allowed",
            "The operation would switch Spaces without authorization. Nothing was sent.",
        ),
        _ => return error,
    };
    error.code = code.into();
    error.message = message.into();
    error
}

pub fn window(value: &mut Value) {
    if value.get("id").is_none() {
        return;
    }
    if let Some(bounds) = value.get("bounds").cloned().filter(Value::is_object) {
        value["frame"] = json!({"x":bounds["X"],"y":bounds["Y"],"width":bounds["Width"],"height":bounds["Height"]});
    }
}
pub fn adapt(value: &mut Value) {
    if let Some(windows) = value.get_mut("windows").and_then(Value::as_array_mut) {
        for value in windows {
            window(value);
        }
    }
    for key in ["window", "before", "after"] {
        if let Some(value) = value.get_mut(key) {
            window(value);
        }
    }
}

pub fn result(value: &mut Value) {
    adapt(value);
    if let Some(dispatched) = value["dispatched"].as_bool() {
        value["requiresObservation"] = json!(dispatched);
        if dispatched {
            value["status"] = json!("dispatched");
        }
    }
    if value["unchanged"] == true {
        value["status"] = json!("unchanged");
    }
    for key in ["windowId", "match"] {
        if value.get(key).is_none() {
            let metadata = ["after", "before", "window"]
                .iter()
                .find_map(|field| value[*field].get(key))
                .cloned();
            if let Some(metadata) = metadata {
                value[key] = metadata;
            }
        }
    }
}
