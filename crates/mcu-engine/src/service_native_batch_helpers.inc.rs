type ValidatedBatchStep = (serde_json::Value, Option<ObservedElement>, Option<serde_json::Value>);

// `focused_target_id` has already verified the returned action ID against this observation.
// Keep values, selections and the internal successor observation out of step metadata.
fn batch_focused_target(stored: &StoredObservation, action: &ActionResult) -> Option<serde_json::Value> {
    let row = stored
        .elements
        .iter()
        .find(|row| row.id == action.element_id && row.focused == Some(true))?;
    let mut descriptor = serde_json::Map::new();
    for (name, value) in [
        ("role", row.role.as_ref()),
        ("subrole", row.subrole.as_ref()),
        ("title", row.title.as_ref()),
        ("description", row.description.as_ref()),
    ] {
        if let Some(value) = value {
            descriptor.insert(name.into(), serde_json::Value::String(value.clone()));
        }
    }
    descriptor.insert("elementId".into(), serde_json::json!(row.id));
    if let Some(bounds) = row.frame {
        descriptor.insert("bounds".into(), serde_json::json!(bounds));
    }
    if row.secure {
        descriptor.insert("secure".into(), serde_json::json!(true));
    }
    Some(serde_json::Value::Object(descriptor))
}

impl LocalEngine {
    fn prepare_batch_steps(
        &self,
        args: &serde_json::Value,
        steps: &[serde_json::Value],
        initial: &StoredObservation,
        window_id: Option<u32>,
        public: &str,
        control: &RequestControl,
    ) -> Result<Vec<ValidatedBatchStep>, EngineError> {
        use serde_json::json;
        let mut normalized = Vec::new();
        // Validate every declaration before consuming the initial authority or dispatching input.
        for (index, step) in steps.iter().enumerate() {
            let normalized_step = (|| -> Result<_, EngineError> {
            validate_batch_declaration(step, initial, window_id)?;
            if let Some(expect) = step.get("expect") {
                validate_batch_expectation(expect, initial)?;
            }
            let kind = saved_workflow::text(step, "type");
            if ![
                "click",
                "set_value",
                "type_text",
                "press_key",
                "scroll",
                "drag",
                "move",
                "wait",
                "capture",
            ]
            .contains(&kind)
            {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Unknown batch step type",
                ));
            }
            if kind == "wait" && step["ms"].as_u64().is_none_or(|n| n > 10000) {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Batch wait ms must be 0-10000",
                ));
            }
            if step.get("durationMs").is_some_and(|v| {
                v.as_u64()
                    .is_none_or(|n| n > if kind == "move" { 10000 } else { 120000 })
            }) || step
                .get("settleMs")
                .is_some_and(|v| v.as_u64().is_none_or(|n| n > 5000))
                || step["expect"]
                    .get("timeoutMs")
                    .is_some_and(|v| v.as_u64().is_none_or(|n| n > 10000))
            {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Invalid action duration, settle or expectation timeout",
                ));
            }
            let mut selector = step["elementId"]
                .as_str()
                .map(|id| {
                    initial
                        .elements
                        .iter()
                        .find(|r| r.id == id)
                        .cloned()
                        .ok_or(EngineError::ElementNotObserved)
                })
                .transpose()?;
            let visual_id = step["textId"].as_str().map(str::to_owned).or_else(|| {
                step.get("markId").map(|id| {
                    id.as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| id.to_string())
                })
            });
            let visual = if let Some(id) = visual_id {
                let intent = match self.describe_visual_intent(public, &id, control) {
                    Ok(intent) => intent,
                    Err(error) if error.code() == "visual_intent_unavailable" => {
                        json!({"kind":"initial_only","visualId":id})
                    }
                    Err(error) => return Err(error),
                };
                if intent["kind"] == "element" {
                    selector = intent["elementId"]
                        .as_str()
                        .and_then(|id| initial.elements.iter().find(|r| r.id == id))
                        .cloned();
                }
                Some(intent)
            } else {
                None
            };
            if !["wait", "capture"].contains(&kind) {
                if kind == "set_value" {
                    self.batch_set_value_request(step, public, initial, "Invalid batch action declaration")?;
                } else {
                    let wire = self.batch_action_wire(step, args, public, initial)?;
                    let _: EngineRequest = serde_json::from_value(wire).map_err(|_| {
                        saved_workflow::fail("invalid_step", "Invalid batch action declaration")
                    })?;
                }
            }
            Ok((step.clone(), selector, visual))
            })()
            .map_err(|error| {
                if error.outcome() != Outcome::Refused {
                    return error;
                }
                let mut details = error
                    .details()
                    .cloned()
                    .filter(serde_json::Value::is_object)
                    .unwrap_or_else(|| json!({}));
                details["index"] = json!(index);
                EngineError::Structured {
                    code: error.code().to_owned(),
                    message: error.to_string(),
                    details,
                }
            })?;
            normalized.push(normalized_step);
        }
        Ok(normalized)
    }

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
        let perceived = self.guarded_perceive_from_source(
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
                allow_missing_screenshot: false,
            },
            authority.as_str(),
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
            self.discard_perception_publication(
                &perceived.observation.observation_id,
                perceived.screenshot.as_ref().map(|image| image.capture_id.as_str()),
                control,
            );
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
        intervention: &InterventionStatus,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        use serde_json::json;
        let checkpoint = || {
            control.check_before_dispatch()?;
            self.require_operator(control, app)?;
            self.interventions.validate(intervention)
        };
        let window_id = args["windowId"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok());
        let options = PerceptionOptions {
            observe: ObserveOptions::bounded(
                AppTarget::Pid { pid: app.pid },
                saved_workflow::number(args, "limit", 1000) as usize,
                saved_workflow::number(args, "depth", 32) as usize,
            ),
            window_id,
            image: ImageOptions::default(),
            text: None,
            marks: None,
            include_screenshot: true,
            capture_authority: false,
            allow_missing_screenshot: false,
        };
        let mut retried = false;
        let paired = loop {
            checkpoint()?;
            match self.guarded_perceive(options.clone(), control) {
                Err(error) if error.code() == "observation_changed" && !retried => {
                    retried = true;
                    // A passive paired read may be retried once; no input is replayed.
                    let until = Instant::now() + Duration::from_millis(150);
                    while Instant::now() < until {
                        checkpoint()?;
                        std::thread::sleep(
                            until
                                .saturating_duration_since(Instant::now())
                                .min(Duration::from_millis(25)),
                        );
                    }
                }
                result => break result?,
            }
        };
        let observation = paired.observation;
        if observation.truncated || observation.truncated_by_time {
            self.observation_store().retire(&observation.observation_id);
            return Err(saved_workflow::fail(
                "successor_read_incomplete",
                "Batch capture observation is incomplete",
            ));
        }
        if let Err(error) = checkpoint() {
            self.observation_store().retire(&observation.observation_id);
            return Err(error);
        }
        let screenshot = paired.screenshot.ok_or_else(|| {
            self.observation_store().retire(&observation.observation_id);
            saved_workflow::fail("capture_failed", "Batch capture returned no image")
        })?;
        let mut result = serde_json::to_value(&observation).map_err(|_| {
            self.observation_store().retire(&observation.observation_id);
            saved_workflow::fail("capture_failed", "Cannot encode batch observation")
        })?;
        result["screenshot"] = serde_json::to_value(screenshot).map_err(|_| {
            self.observation_store().retire(&observation.observation_id);
            saved_workflow::fail("capture_failed", "Cannot encode batch screenshot")
        })?;
        result["coherence"] = json!({"mode":"validated_before_after"});
        Ok(result)
    }
    fn batch_set_value_request(
        &self,
        step: &serde_json::Value,
        authority: &str,
        stored: &StoredObservation,
        invalid: &str,
    ) -> Result<EngineRequest, EngineError> {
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
        Ok(EngineRequest::SetValue(SetValueOptions {
            observation_id: authority.to_owned(),
            element_id: id.to_owned(),
            text: step["text"].as_str()
                .ok_or_else(|| saved_workflow::fail("invalid_step", invalid))?.to_owned(),
        }))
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
            if operation.get(key).is_none()
                && let Some(value) = args.get(key) {
                    operation[key] = value.clone();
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
