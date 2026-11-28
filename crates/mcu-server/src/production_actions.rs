use super::{
    MigrationServer,
    production::{success, target, text},
    production_errors::{PublicError, PublicResult},
};
use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

fn delivery(args: &Value) -> &'static str {
    if args["foreground"] == "lease" {
        "foreground_lease"
    } else {
        "background"
    }
}

fn input_target(args: &Value) -> PublicResult<Value> {
    let candidates = [
        args.get("elementId").is_some(),
        args.get("textId").is_some(),
        args.get("markId").is_some(),
        args.get("target").is_some(),
        args.get("x").is_some() || args.get("y").is_some(),
    ];
    if candidates.into_iter().filter(|present| *present).count() != 1 {
        return Err(PublicError::invalid(
            "supply exactly one elementId, textId, markId, focused target or x/y pair",
        ));
    }
    if let Some(id) = args.get("elementId") {
        return Ok(json!({"kind":"element","elementId":id}));
    }
    if let Some(id) = args.get("textId").or_else(|| args.get("markId")) {
        return Ok(
            json!({"kind":"visual","visualId":id.as_str().map(str::to_owned).unwrap_or_else(||format!("m{id}"))}),
        );
    }
    if args["target"] == "focused" {
        return Ok(json!({"kind":"focused"}));
    }
    if args["x"].is_number() && args["y"].is_number() {
        return Ok(json!({"kind":"point","x":args["x"],"y":args["y"]}));
    }
    Err(PublicError::invalid("both x and y are required"))
}

impl MigrationServer {
    pub(super) async fn production_action(
        &self,
        name: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        if name == "macos_set_value" {
            // production_call has already applied the published schema's stripping and bounds.
            let options = serde_json::from_value(args.clone()).map_err(|error| {
                PublicError::invalid(format!("invalid set-value fields: {error}"))
            })?;
            return Ok(success(
                self.public_typed_action_data(
                    mcu_engine::EngineRequest::SetValue(options),
                    &args,
                    cancellation,
                )
                .await?,
            ));
        }
        let observation = args["observationId"].clone();
        let mut fields = json!({"observationId":observation});
        let method = match name {
            "macos_select_text" => {
                for key in ["elementId", "text", "prefix", "suffix", "selection"] {
                    if let Some(value) = args.get(key) {
                        fields[key] = value.clone();
                    }
                }
                "select_text"
            }
            "macos_secondary_action" => {
                fields["elementId"] = args["elementId"].clone();
                fields["action"] = args["action"].clone();
                "secondary_action"
            }
            "macos_press_key" if args.get("app").is_some() => {
                if args.get("observationId").is_some() {
                    return Err(PublicError::invalid(
                        "supply app or observationId, not both",
                    ));
                }
                fields = json!({"target":target(text(&args,"app")?),"key":args["key"],"durationMs":args["durationMs"].as_u64().unwrap_or(0),"delivery":delivery(&args)});
                "press_key"
            }
            "macos_drag" => {
                let points = args.get("points").cloned().unwrap_or_else(
                    || json!([{"x":args["x"],"y":args["y"]},{"x":args["to_x"],"y":args["to_y"]}]),
                );
                fields["target"] = json!({"kind":"point","x":points[0]["x"],"y":points[0]["y"]});
                fields["operation"] = json!({"kind":"drag","points":points,"delivery":delivery(&args),"pointerRoute":args["pointerRoute"],"backgroundModifier":args["backgroundModifier"]});
                "compatibility_action"
            }
            "macos_context_menu" => {
                let selected = input_target(&args)?;
                if selected["kind"] == "element" {
                    fields["elementId"] = selected["elementId"].clone();
                    fields["menuMethod"] = args["method"].clone();
                    fields["delivery"] = json!("background");
                    if let Some(path) = args.get("path") {
                        fields["path"] = path.clone();
                    }
                    "context_menu"
                } else {
                    fields["target"] = selected;
                    fields["operation"] = json!({"kind":"context_menu","menuMethod":args["method"],"path":args["path"],"delivery":"background"});
                    "compatibility_action"
                }
            }
            "macos_scroll_to" => {
                fields["elementId"] = args["elementId"].clone();
                for key in [
                    "mode",
                    "vertical",
                    "horizontal",
                    "direction",
                    "pages",
                    "strategy",
                ] {
                    if let Some(value) = args.get(key) {
                        fields[key] = value.clone();
                    }
                }
                "scroll_to"
            }
            _ => {
                let operation = match name {
                    "macos_click" => {
                        let mut operation = json!({"kind":"click","button":args["button"],"count":args["count"],"durationMs":args["durationMs"].as_u64().unwrap_or(0),"delivery":delivery(&args),"pointerRoute":args["pointerRoute"]});
                        for key in ["key", "backgroundModifier"] {
                            if let Some(value) = args.get(key) {
                                operation[key] = value.clone();
                            }
                        }
                        operation
                    }
                    "macos_move" => {
                        json!({"kind":"hover","durationMs":args["durationMs"].as_u64().unwrap_or(1000),"delivery":delivery(&args),"pointerRoute":args["pointerRoute"]})
                    }
                    "macos_scroll" => {
                        json!({"kind":"scroll","direction":args["direction"],"amount":args["amount"],"delivery":delivery(&args),"pointerRoute":"auto"})
                    }
                    "macos_press_key" => {
                        json!({"kind":"key","key":args["key"],"durationMs":args["durationMs"].as_u64().unwrap_or(0),"delivery":delivery(&args)})
                    }
                    "macos_type_text" => {
                        json!({"kind":"type_text","text":args["text"],"mode":args["mode"],"overwrite":args["overwrite"],"disableSubstitutions":args["disableSubstitutions"],"textRoute":args["textRoute"],"delivery":delivery(&args)})
                    }
                    _ => return Err(PublicError::unsupported(name)),
                };
                fields["target"] = if matches!(name, "macos_type_text" | "macos_press_key") {
                    json!({"kind":"focused"})
                } else {
                    input_target(&args)?
                };
                fields["operation"] = operation;
                "compatibility_action"
            }
        };
        let mut data = self.public_action_data(method, fields, &args, cancellation)
            .await.map_err(|mut error| {
                if error.code == "no_focused_element" && args["target"] != "focused" {
                    let missing = match name {
                        "macos_type_text" => Some(("no_text_focus", "Nothing has text focus; no text was sent. Focus a text control and observe again.")),
                        "macos_press_key" => Some(("no_key_focus", "Nothing has key focus; no key was sent. Focus a control and observe again.")),
                        _ => None,
                    };
                    if let Some((code, message)) = missing {
                        error.code = code.into();
                        error.message = message.into();
                    }
                }
                error
            })?;
        if name == "macos_type_text"
            && let Some(previous) = data.pointer("/typing/replaced/compatibility").cloned()
        {
            if let Some(replaced) = data
                .pointer_mut("/typing/replaced")
                .and_then(Value::as_object_mut)
            {
                replaced.remove("compatibility");
            }
            data["replaced"] = previous;
        }
        let partial = data["postReadError"].as_str().filter(|code| {
            matches!(
                *code,
                "substitutions_applied" | "secure_field" | "focus_unconfirmed" | "focus_not_moved"
            )
        });
        if name == "macos_type_text"
            && let Some(code) = partial
        {
            // The edit was already dispatched. Preserve its non-replayable delivery and
            // recovery report rather than presenting a changed value as verified success.
            return Err(PublicError {
                code: code.into(),
                message: "Typing stopped after dispatch; observe the field before deciding what to do and do not replay the action.".into(),
                details: json!({
                    "outcome": "unknown",
                    "replay": false,
                    "dispatched": data["dispatched"],
                    "requiresObservation": true,
                    "typing": data.get("typing"),
                    "substitutions": data.get("substitutions"),
                    "difference": data.get("difference"),
                }),
            });
        }
        // Legacy `submitted: return` meant the terminal key was posted, not that the app
        // accepted a submission. Publish it only when exact progress proves that post, while
        // retaining the engine's explicitly unconfirmed/no-replay outcome.
        let terminal_return_posted = name == "macos_type_text"
            && args["text"].as_str().is_some_and(|text| {
                let terminal_units = if text.ends_with("\r\n") {
                    2
                } else if text.ends_with('\r') || text.ends_with('\n') {
                    1
                } else {
                    return false;
                };
                let units = text.encode_utf16().count();
                let typing = &data["typing"];
                data["dispatched"] == true
                    && data["requiresObservation"] == true
                    && data["postReadError"] == "control_effect_unconfirmed"
                    && typing["route"] == "keys_fields"
                    && typing["verified"] == false
                    && typing["controlKeysPosted"]
                        .as_u64()
                        .is_some_and(|count| count > 0)
                    && typing["totalUtf16Units"].as_u64() == u64::try_from(units).ok()
                    && typing["postedUtf16Units"].as_u64() == u64::try_from(units).ok()
                    && typing["confirmedUtf16Units"].as_u64()
                        == u64::try_from(units - terminal_units).ok()
            });
        if terminal_return_posted {
            data["submitted"] = json!("return");
            data["submissionVerified"] = json!(false);
            data["outcome"] = json!("unknown");
            data["replay"] = json!(false);
            let notice = "Return was posted; submission is unconfirmed. Observe before deciding what to do; do not replay.";
            let previous = data["message"].as_str().unwrap_or("");
            data["message"] = json!(if previous.is_empty() {
                notice.to_owned()
            } else {
                format!("{previous} {notice}")
            });
        }
        Ok(success(data))
    }
}
