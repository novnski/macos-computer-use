use super::{MigrationServer, production::{PublicError, PublicResult, refuse_options, success, target, text}};
use rmcp::model::CallToolResult;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

impl MigrationServer {
    pub(super) async fn production_read(&self, name: &str, args: Value, cancellation: CancellationToken) -> PublicResult<CallToolResult> {
        match name {
            "macos_observe" | "macos_find" | "macos_read_text" | "macos_screenshot" | "macos_zoom" => self.production_perception(name, args, cancellation).await,
            "macos_permissions" => Ok(success(self.public_data("permissions", json!({}), cancellation).await?)),
            "macos_list_apps" => {
                let mut result = self.public_data("applications", json!({}), cancellation).await?;
                let apps = result["running"].as_array_mut().map(|apps| {
                    if args["includeBackground"] != true { apps.retain(|app| app["activationPolicy"] == "regular"); }
                    std::mem::take(apps)
                }).unwrap_or_default();
                Ok(success(json!({"apps":apps})))
            }
            "macos_activity" => {
                let entries = self.public_data("activity", json!({"limit":args["limit"]}), cancellation).await?;
                Ok(success(json!({"entries":entries})))
            }
            "turn_ended" => Ok(success(self.public_data("turn_ended", json!({"session_id":self.session_id}), cancellation).await?)),
            "macos_feedback" => Ok(success(self.public_data("operator_status", json!({"session_id":self.session_id,"target_key":null}), cancellation).await?)),
            "macos_consent" => Ok(success(self.public_data("desktop_read", json!({"kind":"consent","classify":args.get("classify").cloned().unwrap_or_else(||json!([]))}), cancellation).await?)),
            "macos_blockers" => {
                let target = args["app"].as_str().map(target);
                Ok(success(self.public_data("blockers", json!({"target":target,"limit":500,"maxDepth":16}), cancellation).await?))
            }
            "macos_start_app" | "macos_activate_app" | "macos_quit_app" | "macos_window" => self.production_system(name, args, cancellation).await,
            "macos_menu" => {
                refuse_options(&args, &["expect","settleMs","effect","includeScreenshot"])?;
                let method = text(&args,"action")?;
                let target = if let Some(app) = args["app"].as_str() { target(app) } else { return Err(PublicError::unsupported("menu invoke with observationId only")); };
                let request = if method == "list" { json!({"target":target,"menu":args["menu"],"depth":args["depth"].as_u64().unwrap_or(4),"limit":args["limit"].as_u64().unwrap_or(500)}) }
                else { json!({"target":target,"path":args["path"]}) };
                Ok(success(self.public_data(if method == "list" {"menu_list"} else {"menu_invoke"}, request, cancellation).await?))
            }
            "macos_layout" => Ok(success(self.public_data("desktop_read", json!({"kind":"topology","limit":args["limit"]}), cancellation).await?)),
            "macos_menu_extras" => {
                let operation = args["operation"].as_str().unwrap_or("list");
                let (method, request) = if operation == "list" {
                    ("desktop_read", json!({"kind":"menu_extras","target":args["app"].as_str().map(target),"includeMenus":args["includeMenus"],"limit":args["limit"]}))
                } else { ("desktop_action", json!({"listId":args["listId"],"itemId":args["itemId"],"operation":operation,"action":args["action"],"route":args["route"],"path":args["path"]})) };
                Ok(success(self.public_data(method, request, cancellation).await?))
            }
            "macos_notifications" | "macos_dock" => Ok(success(self.public_data("desktop_read", if name == "macos_dock" {json!({"kind":"dock"})} else {json!({"kind":"notifications","limit":args["limit"]})}, cancellation).await?)),
            "macos_agent_desk" => {
                let mut request = args;
                if let Some(app) = request.as_object_mut().and_then(|args|args.remove("app")) { request["target"] = target(app.as_str().unwrap_or("")); }
                request.as_object_mut().unwrap().remove("summary");
                Ok(success(self.public_data("agent_desk", request, cancellation).await?))
            }
            "macos_shortcuts" | "macos_script" => {
                let action = if name == "macos_script" { "script_run" } else { match args["action"].as_str() { Some("list") => "shortcuts", Some("run") => "shortcut_run", _ => "app_actions" } };
                Ok(success(self.public_data("structured", json!({"action":action,"args":args}), cancellation).await?))
            }
            "macos_workflow" => Ok(success(self.public_data("saved_workflow", args, cancellation).await?)),
            "macos_teach" => Ok(success(self.public_data("teach", args, cancellation).await?)),
            "macos_batch" => Ok(success(self.public_data("native_batch", args, cancellation).await?)),
            "macos_wait" => {
                let mut request=args.clone();
                if let Some(app)=request.as_object_mut().unwrap().remove("app"){request["target"]=target(app.as_str().unwrap_or(""));}
                request.as_object_mut().unwrap().remove("format");
                Ok(success(self.public_data("compatibility_wait", request, cancellation).await?))
            },
            "macos_record" => {
                refuse_options(&args,&["directory"])?;
                let action = text(&args,"action")?;
                let (method, request) = match action {
                    "start" => ("recording_start",json!({"target":target(text(&args,"app")?),"windowId":args["windowId"],"fps":args["fps"].as_u64().unwrap_or(5),"maxDurationSeconds":args["maxDurationMs"].as_u64().unwrap_or(30000).div_ceil(1000),"maxBytes":args["maxBytes"].as_u64().unwrap_or(64*1024*1024),"audio":false,"engine":args["engine"].as_str().unwrap_or("auto"),"ownerPid":std::process::id()})),
                    "stop" => ("recording_stop",json!({"recording_id":text(&args,"recordingId")?})),
                    _ => ("recording_status",json!({"recording_id":args["recordingId"]})),
                };
                Ok(success(self.public_data(method,request,cancellation).await?))
            }
            _ => Err(PublicError::unsupported(name)),
        }
    }

    async fn production_system(&self, name: &str, args: Value, cancellation: CancellationToken) -> PublicResult<CallToolResult> {
        refuse_options(&args,&["open","onAgentDesk","force"])?;
        let app = text(&args,"app")?;
        let launch = name == "macos_start_app";
        let read = if launch { json!({"kind":"launch","bundlePath":app}) } else { json!({"kind":"app","target":target(app)}) };
        let state = self.public_data("system_read",read,cancellation.clone()).await?;
        if name == "macos_window" && args["operation"] == "get" { return Ok(success(state)); }
        let observation_id = state["observationId"].as_str().ok_or_else(||PublicError::invalid("window/launch observation unavailable; wait for quiet and read again"))?;
        let operation = match name { "macos_start_app" => "start", "macos_activate_app" => "activate", "macos_quit_app" => "quit", _ => text(&args,"operation")? };
        let mut request = json!({"observationId":observation_id,"action":operation});
        if name == "macos_window" {
            let windows = state["windows"].as_array().ok_or_else(||PublicError::invalid("no windows"))?;
            let candidates = windows.iter().filter(|window| args["windowId"].is_null() || window["windowId"] == args["windowId"] || window["id"] == args["windowId"]).collect::<Vec<_>>();
            if candidates.len() != 1 { return Err(PublicError::invalid("choose exactly one actionable windowId from macos_window get")); }
            request["windowId"] = candidates[0]["id"].clone();
            for key in ["x","y","width","height","displayId","allowSpaceSwitch"] { if let Some(value) = args.get(key) { request[key] = value.clone(); } }
            match operation {
                "enter_full_screen" | "exit_full_screen" => { request["action"] = json!("fullscreen");request["enabled"] = json!(operation == "enter_full_screen"); }
                "move_to_agent_display" => return Err(PublicError::unsupported("move_to_agent_display")),
                _ => {}
            }
        }
        Ok(success(self.public_data("system_action",request,cancellation).await?))
    }
}
