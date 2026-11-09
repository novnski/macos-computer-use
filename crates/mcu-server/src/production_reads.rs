use super::{
    MigrationServer,
    production::{PublicError, PublicResult, refuse_options, success, target, text},
};
use mcu_engine::{EngineRequest, EngineResponse};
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
                self.permissions_with_identity(false, cancellation).await?,
            )),
            "macos_list_apps" => {
                let rows = mcu_engine::ApplicationRowsRequest {
                    shape: mcu_engine::ApplicationRowShape::Public,
                    include_background: args["includeBackground"] == true,
                };
                let response = self
                    .public_engine_request(
                        EngineRequest::ApplicationInventory {
                            probe: None,
                            rows: Some(rows),
                        },
                        cancellation,
                    )
                    .await?;
                let EngineResponse::ApplicationRows(mcu_engine::ApplicationRows::Public(apps)) =
                    response
                else {
                    return Err(PublicError::invalid(
                        "application inventory response was mismatched",
                    ));
                };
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
                // Classify the target's own modal UI from the engine's passive observation; the
                // raw observation is never returned.
                let response = self
                    .public_request(
                        "blockers",
                        json!({"target":target,"limit":500,"maxDepth":16}),
                        cancellation,
                    )
                    .await?;
                let EngineResponse::Blockers(snapshot) = response else {
                    return Err(PublicError::invalid(
                        "blocker read returned another response",
                    ));
                };
                Ok(success(super::blocker_report_data(snapshot)))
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
                    let mut request = json!({
                        "listId": args["listId"],
                        "itemId": args["itemId"],
                        "operation": operation,
                        "action": args["action"].as_str().unwrap_or("AXPress"),
                        "route": args["route"].as_str().unwrap_or("open_menu"),
                    });
                    if let Some(path) = args.get("path").filter(|value| !value.is_null()) {
                        request["path"] = path.clone();
                    }
                    ("desktop_action", request)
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
                let response = self
                    .public_request("compatibility_wait", request, cancellation)
                    .await?;
                let EngineResponse::CompatibilityWait(mut wait) = response else {
                    return Err(PublicError::invalid("mismatched wait response"));
                };
                super::production_publication::stage_wait(&wait);
                let mut data = serde_json::to_value(&wait)
                    .map_err(|error| PublicError::invalid(error.to_string()))?;
                super::production_observations::adapt(&mut data);
                super::production_windows::adapt(&mut data);
                if data["matched"] == false {
                    return Err(PublicError{code:"wait_timeout".into(),message:"No requested condition held within the wait deadline; nothing was changed".into(),details:data});
                }
                let formatted = wait.observation.take().map(|observation| {
                    let observation = super::PresentedObservation::from(observation);
                    if args["format"] == "json" {
                        let mut compact = serde_json::to_value(&observation)
                            .expect("presented observation is JSON serializable");
                        compact["elements"] = Value::Array(
                            observation
                                .elements
                                .iter()
                                .map(super::compact_element)
                                .collect(),
                        );
                        let mut output = data.clone();
                        output["observation"] = compact;
                        json!({"ok":true,"data":output}).to_string()
                    } else {
                        let mut output = data.clone();
                        if let Some(object) = output.as_object_mut() {
                            object.remove("observation");
                        }
                        format!(
                            "{}\nobservation:\n{}",
                            json!({"ok":true,"data":output}),
                            super::observation_text(&observation, super::RustObserveFilter::All),
                        )
                    }
                });
                let mut result = success(data);
                if let Some(formatted) = formatted
                    && let Some(first) = result.content.first_mut()
                {
                    *first = rmcp::model::ContentBlock::text(formatted);
                }
                Ok(result)
            }
            "macos_record" => {
                let (method, request, multiple) = super::production_recording::request(&args)?;
                let data = super::production_recording::result(
                    self.public_data(method, request, cancellation).await?,
                    multiple,
                );
                let links = if args["action"] == "stop" {
                    super::production_recording::links(&data)
                } else {
                    Vec::new()
                };
                let mut result = success(data);
                result.content.extend(links);
                Ok(result)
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
            for key in ["observationId", "expiresInMs", "expiresInSeconds"] {
                state.as_object_mut().unwrap().remove(key);
            }
            return Ok(success(state));
        }
        let observation_id = state["observationId"]
            .as_str()
            .ok_or_else(|| super::production_windows::read_withheld(&state))?;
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
                return Err(PublicError {
                    code: if args["windowId"].is_null() {
                        "window_required"
                    } else {
                        "window_not_found"
                    }
                    .into(),
                    message: "Choose one exact windowId from macos_window get; no action was sent"
                        .into(),
                    details: json!({"delivery":"not_delivered"}),
                });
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
                _ => {}
            }
        }
        let mut data = self
            .public_action_data("system_action", request, &args, cancellation)
            .await
            .map_err(|error| {
                if name == "macos_window" {
                    super::production_windows::action_error(error)
                } else {
                    error
                }
            })?;
        if name == "macos_window" {
            super::production_windows::result(&mut data);
            data["operation"] = json!(operation);
        }
        Ok(success(data))
    }
}
