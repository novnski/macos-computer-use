//! The legacy worker wire format is a production transport over the Rust adapters.
use super::{
    MigrationServer,
    production::{success, target, text},
    production_errors::{PublicError, PublicResult},
};
use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

impl MigrationServer {
    /// Permissions plus the serving engine's process identity. Clients compare `buildId` with
    /// the installed app, so the MCP tool and the worker wire report the same fields.
    pub(super) async fn permissions_with_identity(
        &self,
        recheck_screen_capture: bool,
        cancellation: CancellationToken,
    ) -> PublicResult<Value> {
        let mut data = self
            .public_data(
                "worker_permissions",
                json!({"recheckScreenCapture":recheck_screen_capture}),
                cancellation.clone(),
            )
            .await?;
        let identity = self
            .public_data("lifecycle", json!({"action":"status"}), cancellation)
            .await?;
        if let Some(data) = data.as_object_mut() {
            for key in [
                "pid",
                "buildId",
                "sourceBuildId",
                "instanceId",
                "busy",
                "activeRequests",
                "activeSessions",
                "pendingCaptureConfirmation",
                "stopping",
            ] {
                if let Some(value) = identity.get(key) {
                    data.insert(key.into(), value.clone());
                }
            }
        }
        Ok(data)
    }

    pub(super) async fn worker_request(
        &self,
        method: &str,
        mut args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<Value> {
        if method == "permissions" {
            return self
                .permissions_with_identity(args["recheckScreenCapture"] == true, cancellation)
                .await;
        }
        if method == "capabilities" {
            let permissions = self
                .public_data(
                    "worker_permissions",
                    json!({"recheckScreenCapture":false}),
                    cancellation,
                )
                .await?;
            return permissions
                .get("capabilities")
                .cloned()
                .ok_or_else(|| PublicError::unsupported("native capability report"));
        }
        if method == "consent_wait" || method == "consent_answer" {
            return Err(PublicError {
                code: "consent_not_supported".into(),
                message: "Approval is owned by the MCP host; this server has no app-approval prompts or grants.".into(),
                details: json!({"delivery":"not_delivered"}),
            });
        }
        if method == "consent_open_apps" {
            // Verified private VM app only (activity_control refuses anywhere else).
            return self
                .public_data(
                    "activity_control",
                    json!({"input":{"operation":"open_settings","page":"capture_privacy"}}),
                    cancellation,
                )
                .await;
        }
        if method == "record" {
            let (method, request, multiple) = super::production_recording::request(&args)?;
            return Ok(super::production_recording::result(
                self.public_data(method, request, cancellation).await?,
                multiple,
            ));
        }
        if method == "batch" {
            return result_data(success(
                self.public_data("native_batch", args, cancellation).await?,
            ));
        }
        if method == "activity"
            && args["operation"]
                .as_str()
                .is_some_and(|operation| operation != "list")
        {
            return self
                .public_data("activity_control", json!({"input":args}), cancellation)
                .await;
        }
        if method == "quit_app" {
            super::production::protect_quit_args(&mut args)?;
            let data = self.public_data("quit_app", args, cancellation).await?;
            if ["quit_blocked", "quit_timeout"].contains(&data["status"].as_str().unwrap_or("")) {
                return Err(PublicError {
                    code: data["status"].as_str().unwrap().into(),
                    message: "app did not quit; inspect blockers and never replay automatically"
                        .into(),
                    details: data,
                });
            }
            return Ok(data);
        }
        let direct = match method {
            "clipboard" => Some(("clipboard", clipboard_args(&args)?)),
            "request_permissions" => Some(("request_permissions", json!({}))),
            "e2e_nonfinite" => Some(("diagnostic", json!({"operation":"nonfinite"}))),
            "e2e_raise" => Some(("diagnostic", json!({"operation":"objc_raise"}))),
            "e2e_stall" => Some((
                "diagnostic",
                json!({"operation":"main_queue_stall","durationMs":args["ms"].as_u64().unwrap_or(0)}),
            )),
            "keep_awake" => Some(("keep_awake", json!({"display":args["display"]}))),
            "focus_guard" => {
                let mut request = args.clone();
                if request["action"].is_null() {
                    request["action"] = json!("status");
                }
                if let Some(app) = request.as_object_mut().unwrap().remove("app") {
                    request["target"] = target(app.as_str().unwrap_or(""));
                }
                Some(("focus_guard", request))
            }
            "browser_activity" => Some((
                "browser_activity",
                json!({"browser_pid":args["pid"],"operation":args["operation"],"delivery":args["delivery"]}),
            )),
            "workflow_describe" | "workflow_resolve" => {
                let mut request = args.clone();
                request["action"] = json!(if method == "workflow_describe" {
                    "describe"
                } else {
                    "resolve"
                });
                Some(("saved_workflow", request))
            }
            "teach_show" | "teach_poll" | "teach_close" => {
                let mut request = args.clone();
                request["action"] = json!(method.trim_start_matches("teach_"));
                Some(("teach_control", request))
            }
            "demonstration_start" | "demonstration_poll" | "demonstration_stop" => {
                let mut request = args.clone();
                request["action"] = json!(method.trim_start_matches("demonstration_"));
                Some(("demonstration_control", request))
            }
            "shortcuts" | "shortcut_run" | "app_actions" | "script_run" | "structured_cancel" => {
                Some(("structured", json!({"action":method,"args":args})))
            }
            _ => None,
        };
        if let Some((method, args)) = direct {
            return self.public_data(method, args, cancellation).await;
        }
        let public = match method {
            "list_apps" => "macos_list_apps",
            "observe" | "observe_with_screenshot" => "macos_observe",
            "screenshot" => "macos_screenshot",
            "zoom" => "macos_zoom",
            "read_text" => "macos_read_text",
            "blockers" => "macos_blockers",
            "wait" => "macos_wait",
            "batch" => "macos_batch",
            "menu" => {
                args["action"] = json!("list");
                "macos_menu"
            }
            "quit_app" => "macos_quit_app",
            "record" => "macos_record",
            "macos_layout" => "macos_layout",
            "window" => "macos_window",
            "menu_extras" => "macos_menu_extras",
            "notifications" => "macos_notifications",
            "dock_items" => "macos_dock",
            "feedback" => "macos_feedback",
            "turn_ended" => "turn_ended",
            "activate_app" => "macos_activate_app",
            "start_app" => "macos_start_app",
            "agent_desk" => "macos_agent_desk",
            "consent" => "macos_consent",
            "activity" => "macos_activity",
            "workflow" => "macos_workflow",
            "teach" => "macos_teach",
            "act" => return self.worker_action(args, cancellation).await,
            _ => return Err(PublicError::unsupported(method)),
        };
        if method == "observe_with_screenshot" {
            args["includeScreenshot"] = json!(true);
        }
        if ["observe", "observe_with_screenshot", "wait"].contains(&method) {
            args["format"] = json!("json");
        }
        if ["screenshot", "zoom"].contains(&method)
            && let Some(Value::Object(image)) =
                args.as_object_mut().and_then(|args| args.remove("image"))
        {
            args.as_object_mut().unwrap().extend(image);
        }
        if method == "window" && args["operation"].is_null() {
            args["operation"] = json!("get");
        }
        let include_elements = method == "read_text"
            && (args["includeElements"] == true || args["includeObservation"] == true);
        let mut args = self
            .catalog
            .normalize(public, args)
            .map_err(PublicError::invalid)?;
        if include_elements {
            args["includeElements"] = json!(true);
        }
        result_data(self.production_native(public, args, cancellation).await?)
    }

    async fn worker_action(
        &self,
        mut args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<Value> {
        if let Some(value) = args
            .as_object_mut()
            .and_then(|args| args.remove("targetElementId"))
        {
            args["elementId"] = value;
        }
        let operation = text(&args, "operation")?.to_owned();
        let public = match operation.as_str() {
            "click" => "macos_click",
            "set_value" => "macos_set_value",
            "type_text" => "macos_type_text",
            "press_key" => "macos_press_key",
            "secondary_action" => "macos_secondary_action",
            "select_text" => "macos_select_text",
            "scroll" => "macos_scroll",
            "scroll_to" => "macos_scroll_to",
            "menu_invoke" => {
                args["action"] = json!("invoke");
                "macos_menu"
            }
            "move" => "macos_move",
            "context_menu" => "macos_context_menu",
            "drag" => "macos_drag",
            "paste" => {
                let request = json!({"observationId":args["observationId"],"target":{"kind":"focused"},"operation":{"kind":"paste","text":args["text"],"format":args["format"].as_str().unwrap_or("text"),"delivery":if args["foreground"]=="lease"{"foreground_lease"}else{"background"}}});
                return result_data(success(
                    self.public_action_data("compatibility_action", request, &args, cancellation)
                        .await?,
                ));
            }
            _ => return Err(PublicError::unsupported(&operation)),
        };
        if operation == "context_menu"
            && let Some(value) = args
                .as_object_mut()
                .and_then(|args| args.remove("menuMethod"))
        {
            args["method"] = value;
        }
        let args = self
            .catalog
            .normalize(public, args)
            .map_err(PublicError::invalid)?;
        result_data(self.production_native(public, args, cancellation).await?)
    }
}

fn clipboard_args(args: &Value) -> PublicResult<Value> {
    if args["operation"].is_object() {
        return Ok(args.clone());
    }
    let operation = match args["operation"]
        .as_str()
        .or_else(|| args["action"].as_str())
        .unwrap_or("read")
    {
        "read" => json!({"kind":"read"}),
        "readText" | "read_text" => json!({"kind":"read_text"}),
        "write" => json!({"kind":"write","items":args["items"]}),
        "writeText" | "write_text" => json!({"kind":"write_text","text":args["text"]}),
        // Refused like a malformed write: before the pasteboard is touched, never replayed.
        _ => {
            return Err(PublicError {
                code: "clipboard_invalid".into(),
                message: "unknown clipboard operation; use read, readText, write or writeText"
                    .into(),
                details: json!({"outcome":"refused","replay":false,"delivery":"not_delivered"}),
            });
        }
    };
    Ok(json!({"operation":operation}))
}

pub(super) fn result_data(result: CallToolResult) -> PublicResult<Value> {
    let output = result
        .structured_content
        .clone()
        .or_else(|| {
            result.content.iter().find_map(|item| {
                serde_json::to_value(item).ok().and_then(|item| {
                    item["text"]
                        .as_str()
                        .and_then(|text| serde_json::from_str::<Value>(text).ok())
                })
            })
        })
        .ok_or_else(|| PublicError::invalid("production adapter returned no worker result"))?;
    if output["ok"] == false {
        return Err(PublicError {
            code: output["error"]["code"]
                .as_str()
                .unwrap_or("native_error")
                .into(),
            message: output["error"]["message"]
                .as_str()
                .unwrap_or("native request failed")
                .into(),
            details: output["error"]["details"].clone(),
        });
    }
    let mut data = output.get("data").cloned().unwrap_or(output);
    let images = result
        .content
        .iter()
        .filter_map(|item| serde_json::to_value(item).ok())
        .filter(|item| item["type"] == "image")
        .collect::<Vec<_>>();
    restore_images(&mut data, &images);
    if data.get("captureId").is_some()
        && data.get("screenshot").is_none()
        && let Some(image) = images.first()
    {
        data["data"] = image["data"].clone();
        data["mimeType"] = image["mimeType"].clone();
    }
    if result.is_error == Some(true) {
        return Err(PublicError{code:data["status"].as_str().unwrap_or("native_error").into(),message:"native action did not complete successfully; inspect details and never replay automatically".into(),details:data});
    }
    Ok(data)
}

fn restore_images(data: &mut Value, images: &[Value]) {
    if let Some(image) = data.get_mut("screenshot").and_then(Value::as_object_mut) {
        let index = image
            .remove("imageIndex")
            .and_then(|value| value.as_u64())
            .unwrap_or(0) as usize;
        if let Some(source) = images.get(index) {
            image.insert("data".into(), source["data"].clone());
            image.insert("mimeType".into(), source["mimeType"].clone());
        }
    }
    for key in ["capture", "finalCapture"] {
        if let Some(capture) = data.get_mut(key) {
            restore_images(capture, images);
        }
    }
    if let Some(steps) = data.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps {
            restore_images(step, images);
        }
    }
}
