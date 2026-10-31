impl LocalEngine {
    fn batch_visual_target(
        &self,
        intent: &serde_json::Value,
        authority: &mut String,
        initial_authority: &str,
        step: &mut serde_json::Value,
        stored: &StoredObservation,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        use serde_json::json;
        if intent["kind"] == "element" {
            return Ok(());
        }
        if intent["kind"] == "initial_only" {
            if authority.as_str() != initial_authority {
                return Err(saved_workflow::fail(
                    "visual_intent_unavailable",
                    "An unlabeled mark cannot authorize input after an earlier action changed the observation",
                ));
            }
            step["textId"] = intent["visualId"].clone();
            return Ok(());
        }
        let window_id = intent["windowId"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok())
            .ok_or_else(|| {
                saved_workflow::fail(
                    "visual_target_not_found",
                    "Visual intent has no captured window",
                )
            })?;
        if !stored.windows.iter().any(|w| {
            w.window_id == window_id && intent["windowTitle"].as_str() == Some(w.title.as_str())
        }) {
            return Err(saved_workflow::fail(
                "visual_target_not_found",
                "The recorded visual window changed",
            ));
        }
        let perceived = self.guarded_perceive(
            PerceptionOptions {
                observe: ObserveOptions::bounded(
                    AppTarget::Pid {
                        pid: stored.app.pid,
                    },
                    2000,
                    32,
                ),
                window_id: Some(window_id),
                image: ImageOptions::default(),
                text: Some(TextReadOptions {
                    level: "fast".into(),
                    ..Default::default()
                }),
                marks: None,
                include_screenshot: false,
                capture_authority: false,
            },
            control,
        )?;
        let matches = perceived
            .ocr
            .as_ref()
            .into_iter()
            .flat_map(|o| &o.lines)
            .filter(|line| line.text == saved_workflow::text(intent, "text"))
            .collect::<Vec<_>>();
        let [line] = matches.as_slice() else {
            self.observation_store()
                .retire(&perceived.observation.observation_id);
            return Err(saved_workflow::fail(
                if matches.len() > 1 {
                    "visual_target_ambiguous"
                } else {
                    "visual_target_not_found"
                },
                "Visual intent must resolve uniquely in a fresh capture",
            ));
        };
        *authority = perceived.observation.observation_id;
        step["textId"] = json!(line.id);
        let _ = step.as_object_mut().map(|o| {
            o.remove("elementId");
            o.remove("markId");
        });
        Ok(())
    }
    fn batch_capture(
        &self,
        args: &serde_json::Value,
        app: &RunningApplication,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        use serde_json::json;
        let observation = self.guarded_observe(
            ObserveOptions::bounded(
                AppTarget::Pid { pid: app.pid },
                saved_workflow::number(args, "limit", 1000) as usize,
                saved_workflow::number(args, "depth", 32) as usize,
            ),
            control,
        )?;
        if observation.truncated || observation.truncated_by_time {
            self.observation_store().retire(&observation.observation_id);
            return Err(saved_workflow::fail(
                "successor_read_incomplete",
                "Batch capture observation is incomplete",
            ));
        }
        let capture = self.guarded_capture(
            CaptureOptions {
                target: AppTarget::Pid { pid: app.pid },
                window_id: args["windowId"]
                    .as_u64()
                    .and_then(|n| u32::try_from(n).ok()),
            },
            control,
        )?;
        self.interventions.validate(&observation.intervention)?;
        let mut result = serde_json::to_value(&observation).map_err(|_| {
            saved_workflow::fail("capture_failed", "Cannot encode batch observation")
        })?;
        result["screenshot"] = serde_json::to_value(capture).map_err(|_| {
            saved_workflow::fail("capture_failed", "Cannot encode batch screenshot")
        })?;
        result["screenshot"]["mimeType"] = json!("image/png");
        Ok(result)
    }
    fn batch_action_wire(
        &self,
        step: &serde_json::Value,
        args: &serde_json::Value,
        authority: &str,
        stored: &StoredObservation,
    ) -> Result<serde_json::Value, EngineError> {
        // The native compatibility adapter owns the exact operation and target normalization.
        use serde_json::json;
        let kind = saved_workflow::text(step, "type");
        if kind == "set_value" {
            let id = step["elementId"]
                .as_str()
                .or_else(|| {
                    (step["target"] == "focused").then(|| {
                        stored
                            .elements
                            .iter()
                            .find(|r| r.focused == Some(true))
                            .map(|r| r.id.as_str())
                            .unwrap_or("")
                    })
                })
                .ok_or_else(|| {
                    saved_workflow::fail(
                        "invalid_step",
                        "set_value requires elementId or target:focused",
                    )
                })?;
            return Ok(
                json!({"method":"set_value","observationId":authority,"elementId":id,"text":step["text"]}),
            );
        }
        if kind == "drag" {
            let mut points = step.get("points").cloned().unwrap_or_else(
                || json!([{"x":step["x"],"y":step["y"]},{"x":step["to_x"],"y":step["to_y"]}]),
            );
            if let Some(points) = points.as_array_mut() {
                for point in points {
                    if point.is_array() {
                        *point = json!({"x":point[0],"y":point[1]});
                    }
                }
            }
            return Ok(
                json!({"method":"drag","observationId":authority,"points":points,"delivery":"background","pointerRoute":step["pointerRoute"].as_str().unwrap_or("auto")}),
            );
        }
        let target = if let Some(id) = step["elementId"].as_str() {
            json!({"kind":"element","elementId":id})
        } else if let Some(id) = step["textId"].as_str() {
            json!({"kind":"visual","visualId":id})
        } else if let Some(id) = step.get("markId") {
            json!({"kind":"visual","visualId":id.as_str().map(str::to_owned).unwrap_or_else(||id.to_string())})
        } else if step.get("x").is_some() {
            json!({"kind":"point","x":step["x"],"y":step["y"],"windowId":step.get("windowId").or(args.get("windowId"))})
        } else if step["target"] == "focused" || ["type_text", "press_key"].contains(&kind) {
            json!({"kind":"focused"})
        } else if kind == "scroll" {
            let windows = stored
                .windows
                .iter()
                .filter(|w| {
                    step.get("windowId")
                        .or(args.get("windowId"))
                        .and_then(serde_json::Value::as_u64)
                        .is_none_or(|id| u64::from(w.window_id) == id)
                })
                .collect::<Vec<_>>();
            let [window] = windows.as_slice() else {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Scroll needs a unique window or an explicit target",
                ));
            };
            json!({"kind":"point","x":window.bounds.x+window.bounds.width/2.0,"y":window.bounds.y+window.bounds.height/2.0,"windowId":window.window_id})
        } else {
            return Err(saved_workflow::fail(
                "invalid_step",
                "A pointer action requires an observed target",
            ));
        };
        let mut operation = step.clone();
        let _ = operation.as_object_mut().map(|o| {
            for key in [
                "type",
                "elementId",
                "textId",
                "markId",
                "x",
                "y",
                "windowId",
                "target",
            ] {
                o.remove(key);
            }
        });
        operation["kind"] = json!(match kind {
            "move" => "hover",
            "press_key" => "key",
            other => other,
        });
        let _ = operation.as_object_mut().map(|o| {
            for key in ["expect", "settleMs", "effect", "summary"] {
                o.remove(key);
            }
        });
        for key in ["delivery"] {
            if operation.get(key).is_none() {
                if let Some(value) = args.get(key) {
                    operation[key] = value.clone();
                }
            }
        }
        if operation["delivery"] == "foreground" {
            operation["delivery"] = json!(if ["click", "move", "scroll"].contains(&kind) {
                "background"
            } else {
                "foreground_lease"
            });
        }
        if kind == "click" {
            if operation.get("button").is_none() {
                operation["button"] = json!("left");
            }
            if operation.get("count").is_none() {
                operation["count"] = json!(1);
            }
            if operation.get("durationMs").is_none() {
                operation["durationMs"] = json!(0);
            }
        }
        if ["move", "press_key"].contains(&kind) && operation.get("durationMs").is_none() {
            operation["durationMs"] = json!(if kind == "move" { 1000 } else { 0 });
        }
        Ok(
            json!({"method":"compatibility_action","observationId":authority,"target":target,"operation":operation}),
        )
    }
}
