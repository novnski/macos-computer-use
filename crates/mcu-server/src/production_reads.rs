use super::{
    MigrationServer,
    production::{PublicError, PublicResult, refuse_options, success, target, text},
};
use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

impl MigrationServer {
    pub(super) async fn production_read(
        &self,
        name: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        match name {
            "macos_observe" | "macos_find" | "macos_read_text" | "macos_screenshot"
            | "macos_zoom" => self.production_perception(name, args, cancellation).await,
            "macos_permissions" => Ok(success(
                self.public_data(
                    "worker_permissions",
                    json!({"recheckScreenCapture":false}),
                    cancellation,
                )
                .await?,
            )),
            "macos_list_apps" => {
                let mut result = self
                    .public_data("applications", json!({}), cancellation)
                    .await?;
                let apps = result["running"]
                    .as_array_mut()
                    .map(|apps| {
                        if args["includeBackground"] != true {
                            apps.retain(|app| app["activationPolicy"] == "regular");
                        }
                        std::mem::take(apps)
                    })
                    .unwrap_or_default();
                Ok(success(json!({"apps":apps})))
            }
            "macos_activity" => {
                let entries = self
                    .public_data("activity", json!({"limit":args["limit"]}), cancellation)
                    .await?;
                Ok(success(json!({"entries":entries})))
            }
            "turn_ended" => {
                let browser = self.native_bridge.browser.turn_ended().await;
                let mut data = self
                    .public_data(
                        "turn_ended",
                        json!({"session_id":self.session_id}),
                        cancellation,
                    )
                    .await?;
                let browser = browser.map_err(|error| PublicError {
                    code: "browser_cleanup_failed".into(),
                    message: error.to_string(),
                    details: json!({"delivery":"unknown","replay":false}),
                })?;
                data["browser"] = browser;
                Ok(success(data))
            }
            "macos_feedback" => Ok(success(
                self.public_data("feedback", json!({}), cancellation)
                    .await?,
            )),
            "macos_consent" => Ok(success(
                self.public_data(
                    "consent",
                    json!({"classify":args.get("classify").cloned().unwrap_or_else(||json!([]))}),
                    cancellation,
                )
                .await?,
            )),
            "macos_blockers" => {
                let target = args["app"].as_str().map(target);
                Ok(success(
                    self.public_data(
                        "blockers",
                        json!({"target":target,"limit":500,"maxDepth":16}),
                        cancellation,
                    )
                    .await?,
                ))
            }
            "macos_start_app" | "macos_activate_app" | "macos_quit_app" | "macos_window" => {
                self.production_system(name, args, cancellation).await
            }
            "macos_menu" => {
                let method = text(&args, "action")?;
                if method == "list" {
                    return Ok(success(self.public_data("menu_list",json!({"target":target(text(&args,"app")?),"menu":args["menu"],"depth":args["depth"].as_u64().unwrap_or(4),"limit":args["limit"].as_u64().unwrap_or(500)}),cancellation).await?));
                }
                let (method, request) = if args["observationId"].is_string() {
                    (
                        "observation_menu",
                        json!({"observationId":args["observationId"],"path":args["path"]}),
                    )
                } else {
                    (
                        "menu_invoke",
                        json!({"target":target(text(&args,"app")?),"path":args["path"]}),
                    )
                };
                Ok(success(
                    self.public_action_data(method, request, &args, cancellation)
                        .await?,
                ))
            }
            "macos_layout" => {
                let mut layout = self
                    .public_data(
                        "desktop_read",
                        json!({"kind":"topology","limit":args["limit"]}),
                        cancellation.clone(),
                    )
                    .await?;
                layout["placements"] = self
                    .public_data("placement_status", json!({}), cancellation)
                    .await?;
                Ok(success(layout))
            }
            "macos_menu_extras" => {
                let operation = args["operation"].as_str().unwrap_or("list");
                let (method, request) = if operation == "list" {
                    (
                        "desktop_read",
                        json!({"kind":"menu_extras","target":args["app"].as_str().map(target),"includeMenus":args["includeMenus"],"limit":args["limit"]}),
                    )
                } else {
                    (
                        "desktop_action",
                        json!({"listId":args["listId"],"itemId":args["itemId"],"operation":operation,"action":args["action"],"route":args["route"],"path":args["path"]}),
                    )
                };
                Ok(success(
                    self.public_data(method, request, cancellation).await?,
                ))
            }
            "macos_notifications" | "macos_dock" => Ok(success(
                self.public_data(
                    "desktop_read",
                    if name == "macos_dock" {
                        json!({"kind":"dock"})
                    } else {
                        json!({"kind":"notifications","limit":args["limit"]})
                    },
                    cancellation,
                )
                .await?,
            )),
            "macos_agent_desk" => {
                let mut request = args;
                if let Some(app) = request.as_object_mut().and_then(|args| args.remove("app")) {
                    request["target"] = target(app.as_str().unwrap_or(""));
                }
                request.as_object_mut().unwrap().remove("summary");
                Ok(success(
                    self.public_data("agent_desk", request, cancellation)
                        .await?,
                ))
            }
            "macos_shortcuts" | "macos_script" => {
                let action = if name == "macos_script" {
                    "script_run"
                } else {
                    match args["action"].as_str() {
                        Some("list") => "shortcuts",
                        Some("run") => "shortcut_run",
                        _ => "app_actions",
                    }
                };
                Ok(success(
                    self.public_data(
                        "structured",
                        json!({"action":action,"args":args}),
                        cancellation,
                    )
                    .await?,
                ))
            }
            "macos_workflow" => Ok(success(
                self.public_data("saved_workflow", args, cancellation)
                    .await?,
            )),
            "macos_teach" => Ok(success(
                self.public_data("teach", args, cancellation).await?,
            )),
            "macos_batch" => {
                let data = self.public_data("native_batch", args, cancellation).await?;
                let stopped = data["status"] == "stopped";
                let error = data["error"].clone();
                let mut result = success(data);
                if stopped {
                    if let Some(output) = result.structured_content.as_mut() {
                        output["ok"] = json!(false);
                        output["error"] = error;
                        result.content[0] = rmcp::model::ContentBlock::text(output.to_string());
                    }
                    result.is_error = Some(true);
                }
                result.structured_content = None;
                Ok(result)
            }
            "macos_wait" => {
                let mut request = args.clone();
                if let Some(app) = request.as_object_mut().unwrap().remove("app") {
                    request["target"] = target(app.as_str().unwrap_or(""));
                }
                request.as_object_mut().unwrap().remove("format");
                let data = self
                    .public_data("compatibility_wait", request, cancellation)
                    .await?;
                if data["matched"] == false {
                    return Err(PublicError{code:"wait_timeout".into(),message:"No requested condition held within the wait deadline; nothing was changed".into(),details:data});
                }
                Ok(success(data))
            }
            "macos_record" => {
                let (method, request, multiple) = super::production_recording::request(&args)?;
                Ok(success(super::production_recording::result(
                    self.public_data(method, request, cancellation).await?,
                    multiple,
                )))
            }
            _ => Err(PublicError::unsupported(name)),
        }
    }

    async fn production_system(
        &self,
        name: &str,
        mut args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        if name == "macos_start_app" {
            return Ok(success(
                self.public_data("start_app", args, cancellation).await?,
            ));
        }
        if name == "macos_quit_app" {
            super::production::protect_quit_args(&mut args)?;
            let data = self.public_data("quit_app", args, cancellation).await?;
            if ["quit_blocked", "quit_timeout"].contains(&data["status"].as_str().unwrap_or("")) {
                return Err(PublicError {
                    code: data["status"].as_str().unwrap().into(),
                    message: "App did not quit; inspect blockers and never replay automatically"
                        .into(),
                    details: data,
                });
            }
            return Ok(success(data));
        }
        refuse_options(&args, &["open", "onAgentDesk", "force"])?;
        let app = text(&args, "app")?;
        if name == "macos_window" && args["operation"] == "move_to_agent_display" {
            let mut request = json!({"action":"move","target":target(app)});
            if let Some(window) = args.get("windowId") {
                request["windowId"] = window.clone();
            }
            return Ok(success(
                self.public_data("agent_desk", request, cancellation)
                    .await?,
            ));
        }
        let launch = name == "macos_start_app";
        let read = if launch {
            json!({"kind":"launch","bundlePath":app})
        } else {
            json!({"kind":"app","target":target(app)})
        };
        let mut state = self
            .public_data("system_read", read, cancellation.clone())
            .await?;
        if name == "macos_window" && args["operation"] == "get" {
            if args.get("windowId").is_some() {
                let selected = state["windows"]
                    .as_array()
                    .and_then(|windows| {
                        windows
                            .iter()
                            .find(|window| window["windowId"] == args["windowId"])
                    })
                    .cloned()
                    .ok_or_else(|| PublicError {
                        code: "window_not_found".into(),
                        message: "the requested window does not belong to this app".into(),
                        details: json!({"delivery":"not_delivered"}),
                    })?;
                state["window"] = selected;
            }
            return Ok(success(state));
        }
        let observation_id = state["observationId"].as_str().ok_or_else(|| {
            PublicError::invalid(
                "window/launch observation unavailable; wait for quiet and read again",
            )
        })?;
        let operation = match name {
            "macos_start_app" => "start",
            "macos_activate_app" => "activate",
            "macos_quit_app" => "quit",
            _ => text(&args, "operation")?,
        };
        let mut request = json!({"observationId":observation_id,"action":operation});
        if name == "macos_window" {
            let windows = state["windows"]
                .as_array()
                .ok_or_else(|| PublicError::invalid("no windows"))?;
            let candidates = windows
                .iter()
                .filter(|window| {
                    args["windowId"].is_null()
                        || window["windowId"] == args["windowId"]
                        || window["id"] == args["windowId"]
                })
                .collect::<Vec<_>>();
            if candidates.len() != 1 {
                return Err(PublicError::invalid(
                    "choose exactly one actionable windowId from macos_window get",
                ));
            }
            request["windowId"] = candidates[0]["id"].clone();
            for key in ["x", "y", "width", "height", "displayId", "allowSpaceSwitch"] {
                if let Some(value) = args.get(key) {
                    request[key] = value.clone();
                }
            }
            match operation {
                "enter_full_screen" | "exit_full_screen" => {
                    request["action"] = json!("fullscreen");
                    request["enabled"] = json!(operation == "enter_full_screen");
                }
                "move_to_agent_display" => {
                    return Err(PublicError::unsupported("move_to_agent_display"));
                }
                _ => {}
            }
        }
        let mut data = self
            .public_action_data("system_action", request, &args, cancellation)
            .await?;
        if name == "macos_window" {
            data["operation"] = json!(operation);
        }
        Ok(success(data))
    }
}
