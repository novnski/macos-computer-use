use super::*;
impl LocalEngine {
    pub(crate) fn workflow_prepare(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Option<Candidate> {
        if !self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(control.session_id())
        {
            return None;
        }
        if let EngineRequest::ActionContract(options) = request {
            let mut candidate = self.workflow_prepare(&options.request, control)?;
            let common = serde_json::to_value(&options.options).ok()?;
            if let Some(summary) = common["summary"].as_str() {
                candidate.step["label"] = json!(summary.chars().take(200).collect::<String>());
            }
            return Some(candidate);
        }
        let mut wire = serde_json::to_value(request).ok()?;
        if let EngineRequest::StartApp(options) = request {
            let mut step = json!({"do":"launch","app":options.app,"launch":{"open":options.open,"onAgentDesk":options.on_agent_desk,"placement":options.placement}});
            if let Some(summary) = options.summary.as_ref() {
                step["label"] = json!(summary.chars().take(200).collect::<String>());
            }
            return Some(Candidate {
                step,
                before: self.recording_before(
                    AppTarget::Query {
                        query: options.app.clone(),
                    },
                    control,
                ),
            });
        }
        if let EngineRequest::ObservationMenu {
            observation_id,
            path,
        } = request
        {
            let stored = self.observation_store().get(observation_id).ok()?;
            return Some(Candidate {
                step: json!({"do":"menu","app":stored.app.bundle_id.as_deref().unwrap_or(&stored.app.name),"menuPath":path}),
                before: stored.elements,
            });
        }
        if let EngineRequest::SystemAction(options) = request {
            let authority = self
                .system_authorities
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&options.observation_id)
                .cloned()?;
            let app = authority.snapshot.app.as_ref()?;
            let mut step = json!({"app":app.bundle_id.as_deref().unwrap_or(&app.name)});
            match &options.action {
                SystemAction::Quit => return None,
                SystemAction::Start => {
                    step["do"] = json!("launch");
                    step["launch"] = json!({"bundlePath":authority.launch.as_ref()?.path});
                }
                SystemAction::Activate => step["do"] = json!("activate"),
                _ => {
                    step["do"] = json!("window");
                    let mut args = serde_json::to_value(&options.action).ok()?;
                    let operation = args.as_object_mut()?.remove("action")?;
                    let window_title = args["windowId"]
                        .as_str()
                        .and_then(|id| authority.snapshot.windows.iter().find(|w| w.id == id))
                        .map(|w| w.title.clone());
                    if window_title.is_some() {
                        args.as_object_mut()?.remove("windowId");
                    }
                    step["window"] =
                        json!({"operation":operation,"args":args,"title":window_title});
                }
            }
            return Some(Candidate {
                step,
                before: self.recording_before(AppTarget::Pid { pid: app.pid }, control),
            });
        }
        if let EngineRequest::MenuInvoke(options) = request {
            let observation = self
                .guarded_observe(
                    ObserveOptions::bounded(options.target.clone(), 2000, 32),
                    control,
                )
                .ok()?;
            return Some(Candidate {
                step: json!({"do":"menu","app":observation.app.bundle_id.as_deref().unwrap_or(&observation.app.name),"menuPath":options.path}),
                before: observation.elements,
            });
        }
        if wire["method"] == "compatibility_wait" {
            let target: AppTarget = serde_json::from_value(wire["target"].clone()).ok()?;
            let app = native::resolve_target(&target).ok()?;
            return Some(Candidate {
                step: json!({"do":"wait","app":app.bundle_id.as_deref().unwrap_or(&app.name),"conditions":wire["conditions"],"mode":wire["mode"],"timeoutMs":wire["timeoutMs"]}),
                before: Vec::new(),
            });
        }
        if wire["method"] == "compatibility_action" {
            let operation = wire["operation"].clone();
            let target = wire["target"].clone();
            let kind = match text(&operation, "kind") {
                "key" => "press_key",
                "hover" => "move_pointer",
                other => other,
            }
            .to_owned();
            if let Some(values) = operation.as_object() {
                for (key, value) in values {
                    if key != "kind" {
                        wire[key] = value.clone();
                    }
                }
            }
            if let Some(id) = target.get("elementId") {
                wire["elementId"] = id.clone();
            }
            if target["kind"] == "point" {
                wire["x"] = target["x"].clone();
                wire["y"] = target["y"].clone();
            }
            wire["method"] = json!(kind);
        }
        let method = text(&wire, "method");
        let id = wire["observationId"].as_str()?;
        let stored = self.observation_store().get(id).ok()?;
        let row = wire["elementId"]
            .as_str()
            .and_then(|id| stored.elements.iter().find(|e| e.id == id))
            .or_else(|| stored.elements.iter().find(|e| e.focused == Some(true)));
        let kind = match method {
            "press" | "click" => "click",
            "ax_action" | "secondary_action" => "secondary_action",
            "set_value" => "set_value",
            "type_text" | "insert_text" => "type_text",
            "paste" => "paste",
            "press_key" => "press_key",
            "select_text" => "select_text",
            "scroll" => "scroll",
            "scroll_to" => "scroll_to",
            "drag" => "drag",
            "menu_invoke" => "menu",
            _ => return None,
        };
        let mut step = json!({"do":kind,"app":stored.app.bundle_id.as_deref().unwrap_or(&stored.app.name),"options":{}});
        if let Some(summary) = wire["summary"].as_str() {
            step["label"] = json!(summary.chars().take(200).collect::<String>());
        }
        if let Some(row) = row {
            step["target"] = target(&stored.elements, row);
            if row.secure {
                step["secret"] = json!(true);
            }
        }
        if wire.get("x").is_some() && wire.get("y").is_some() {
            step["target"] = point_target(&stored.elements, &wire)?;
        }
        for key in ["key", "action", "button", "count", "menuPath"] {
            if let Some(v) = wire.get(key) {
                step[key] = v.clone();
            }
        }
        if kind == "menu" {
            step["menuPath"] = wire.get("path").cloned().unwrap_or(Value::Null);
        }
        if ["set_value", "type_text", "paste", "select_text"].contains(&kind)
            && !flag(&step, "secret", false)
        {
            step["value"] = wire.get("text").cloned().unwrap_or(Value::Null);
        }
        if kind == "scroll" {
            step["scroll"] = json!({"direction":wire["direction"],"amount":wire["amount"]});
        }
        if kind == "scroll_to" {
            let mut options = serde_json::Map::new();
            for key in [
                "mode",
                "vertical",
                "horizontal",
                "pages",
                "direction",
                "strategy",
            ] {
                if let Some(value) = wire.get(key).filter(|v| !v.is_null()) {
                    options.insert(key.into(), value.clone());
                }
            }
            step["scroll"] = Value::Object(options);
        }
        if kind == "drag" {
            // Only persist semantic endpoints, never desktop coordinates.
            if let Some(points) = wire["points"].as_array() {
                for (index, key) in [(0, "target"), (points.len().saturating_sub(1), "to")] {
                    let point = &points[index];
                    if let Some(r) = point["elementId"]
                        .as_str()
                        .and_then(|id| stored.elements.iter().find(|e| e.id == id))
                    {
                        step[key] = target(&stored.elements, r);
                    } else if let Some(target) = point_target(&stored.elements, point) {
                        step[key] = target;
                    }
                }
            }
            if step.get("to").is_none() {
                return None;
            }
        }
        for key in [
            "mode",
            "overwrite",
            "disableSubstitutions",
            "delivery",
            "textRoute",
            "format",
        ] {
            if let Some(v) = wire.get(key) {
                step["options"][key] = v.clone();
            }
        }
        Some(Candidate {
            step,
            before: stored.elements,
        })
    }
}
impl LocalEngine {
    fn recording_before(
        &self,
        target: AppTarget,
        control: &RequestControl,
    ) -> Vec<ObservedElement> {
        let Ok(observation) =
            self.guarded_observe(ObserveOptions::bounded(target, 2000, 32), control)
        else {
            return Vec::new();
        };
        self.observation_store().retire(&observation.observation_id);
        if observation.truncated
            || observation.truncated_by_time
            || observation.app_unresponsive.is_some()
        {
            Vec::new()
        } else {
            observation.elements
        }
    }
}
