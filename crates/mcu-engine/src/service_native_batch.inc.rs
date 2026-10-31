impl LocalEngine {
    /// Retained batch contract: one public observation and one action lock, up to fifty steps.
    /// Each action gets its predecessor's complete successor; no caller-supplied later id is
    /// accepted as fresh authority. A stopped run retires every internal observation.
    fn native_batch(
        &self,
        args: serde_json::Value,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        use serde_json::{Value, json};
        let steps = args["steps"]
            .as_array()
            .filter(|s| !s.is_empty() && s.len() <= 50)
            .ok_or_else(|| saved_workflow::fail("invalid_batch", "A batch takes 1-50 steps"))?;
        let public = args["observationId"]
            .as_str()
            .ok_or_else(|| saved_workflow::fail("invalid_step", "observationId is required"))?;
        let initial = self.observation_store().get(public)?;
        if self.is_capture_only_authority(public, control)? {
            return Err(saved_workflow::fail(
                "invalid_batch",
                "A screenshot captureId authorizes one action, never a batch; observe first",
            ));
        }
        if !initial.selector_tree_complete {
            return Err(saved_workflow::fail(
                "invalid_step",
                "Batch requires a complete initial observation",
            ));
        }
        self.require_operator(control, &initial.app)?;
        self.interventions.validate(&initial.intervention)?;
        let window_id = args["windowId"]
            .as_u64()
            .and_then(|id| u32::try_from(id).ok());
        if args.get("windowId").is_some()
            && !initial
                .windows
                .iter()
                .any(|w| Some(w.window_id) == window_id)
        {
            return Err(saved_workflow::fail(
                "wrong_window",
                "windowId was not in the authorizing observation",
            ));
        }
        let final_capture = args
            .get("finalCapture")
            .filter(|v| !v.is_null() && **v != false);
        if final_capture.is_some_and(|v| v != true && !v.is_object()) {
            return Err(saved_workflow::fail(
                "invalid_batch",
                "finalCapture must be true or capture options",
            ));
        }
        if steps.iter().filter(|s| s["type"] == "capture").count()
            + usize::from(final_capture.is_some())
            > 5
        {
            return Err(saved_workflow::fail(
                "invalid_batch",
                "At most five captures are allowed per batch",
            ));
        }
        let declared = steps.iter().fold(0u64, |sum, s| {
            sum.saturating_add(saved_workflow::number(s, "ms", 0))
                .saturating_add(
                    saved_workflow::number(s, "durationMs", 0)
                        .saturating_mul(saved_workflow::number(s, "count", 1)),
                )
                .saturating_add(saved_workflow::number(&s["expect"], "timeoutMs", 0))
        });
        if declared > 120000 {
            return Err(saved_workflow::fail(
                "invalid_batch",
                "Declared waits, holds and expectations exceed120000ms",
            ));
        }
        if let Some(app) = args["app"].as_str() {
            if native::resolve_target(&AppTarget::Query { query: app.into() })?.pid
                != initial.app.pid
            {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Batch app differs from the observed app",
                ));
            }
        }
        let mut normalized = Vec::new();
        // Validate every declaration before consuming the initial authority or dispatching input.
        for step in steps {
            validate_batch_declaration(step, &initial, window_id)?;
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
                let wire = self.batch_action_wire(step, &args, public, &initial)?;
                let _: EngineRequest = serde_json::from_value(wire).map_err(|_| {
                    saved_workflow::fail("invalid_step", "Invalid batch action declaration")
                })?;
            }
            normalized.push((step.clone(), selector, visual));
        }
        let started = Instant::now();
        let mut bounded = control.clone();
        let budget = workflow_request_budget_ms(&EngineRequest::NativeBatch(args.clone()))
            .unwrap_or(65000)
            .saturating_sub(5000)
            .max(1);
        let deadline = started + Duration::from_millis(budget);
        bounded.deadline = Some(control.deadline.map_or(deadline, |d| d.min(deadline)));
        let mut authority = self.observation_store().begin_sequence(public)?;
        if normalized
            .iter()
            .any(|(_, _, visual)| visual.as_ref().is_some_and(|v| v["kind"] == "initial_only"))
        {
            self.alias_visual_authority(public, &authority, control)?;
        }
        let initial_authority = authority.clone();
        let mut rows = Vec::new();
        let mut failed = None;
        let mut completed = 0;
        let mut stopped_at = None;
        let mut last_mutation = None;
        let mut last_capture: Option<(usize, String)> = None;
        for (index, (mut step, selector, visual)) in normalized.into_iter().enumerate() {
            if failed.is_some() {
                rows.push(json!({"index":index,"type":step["type"],"status":"not_executed"}));
                continue;
            }
            let step_started = Instant::now();
            let kind = saved_workflow::text(&step, "type").to_owned();
            let mut step_dispatched = false;
            let mut step_details = None;
            let result = (|| -> Result<Value, EngineError> {
                bounded.check_before_dispatch()?;
                let stored = self.observation_store().get(&authority)?;
                self.require_operator(&bounded, &stored.app)?;
                self.interventions.validate(&stored.intervention)?;
                if let Some(intent) = visual {
                    self.batch_visual_target(
                        &intent,
                        &mut authority,
                        &initial_authority,
                        &mut step,
                        &stored,
                        &bounded,
                    )?;
                }
                match validate_batch_target(&initial, &stored, selector.as_ref(), &step, index) {
                    Ok(Some(id)) => step["elementId"] = json!(id),
                    Ok(None) => {}
                    Err((code, details)) => {
                        step_details = Some(details);
                        return Err(saved_workflow::fail(
                            &code,
                            "Original batch target changed; no input was sent for this step",
                        ));
                    }
                }
                if kind == "wait" {
                    let until = Instant::now()
                        + Duration::from_millis(saved_workflow::number(&step, "ms", 0));
                    while Instant::now() < until {
                        bounded.check_before_dispatch()?;
                        self.require_operator(&bounded, &stored.app)?;
                        self.interventions.validate(&stored.intervention)?;
                        std::thread::sleep(
                            until
                                .saturating_duration_since(Instant::now())
                                .min(Duration::from_millis(25)),
                        );
                    }
                    return Ok(json!({"waitedMs":saved_workflow::number(&step,"ms",0)}));
                }
                if kind == "capture" {
                    self.observation_store().retire(&authority);
                    let capture = self.batch_capture(&step, &stored.app, &bounded)?;
                    authority = capture["observationId"]
                        .as_str()
                        .ok_or_else(|| {
                            saved_workflow::fail(
                                "successor_read_incomplete",
                                "Capture has no fresh authority",
                            )
                        })?
                        .into();
                    last_capture = Some((index, authority.clone()));
                    return Ok(json!({"capture":capture}));
                }
                let wire = self.batch_action_wire(&step, &args, &authority, &stored)?;
                let request: EngineRequest = serde_json::from_value(wire).map_err(|_| {
                    saved_workflow::fail("invalid_step", "Invalid batch action options")
                })?;
                let prepared = self.workflow_prepare(&request, &bounded);
                let mut common = serde_json::Map::new();
                for key in ["expect", "settleMs", "effect", "summary"] {
                    if let Some(value) = step.get(key).or(args.get(key)) {
                        common.insert(key.into(), value.clone());
                    }
                }
                if step
                    .get("delivery")
                    .or(args.get("delivery"))
                    .is_some_and(|v| v == "foreground")
                {
                    common.insert("requireFrontmost".into(), json!(true));
                }
                if let Some(id) = common.get("expect").and_then(|e| e["elementId"].as_str()) {
                    let old = initial
                        .elements
                        .iter()
                        .find(|r| r.id == id)
                        .ok_or(EngineError::ElementNotObserved)?;
                    let current = self.observation_store().get(&authority)?;
                    let matches = current
                        .elements
                        .iter()
                        .filter(|r| {
                            r.role == old.role
                                && if old.identifier.is_some() {
                                    r.identifier == old.identifier
                                } else {
                                    r.identity_hash == old.identity_hash
                                }
                        })
                        .collect::<Vec<_>>();
                    let [row] = matches.as_slice() else {
                        return Err(saved_workflow::fail(
                            "invalid_expectation",
                            "Batch expectation target is no longer unique",
                        ));
                    };
                    common.get_mut("expect").expect("found")["elementId"] = json!(row.id);
                }
                let contract: ActionContractOptions = serde_json::from_value(
                    json!({"request":request,"options":common}),
                )
                .map_err(|_| saved_workflow::fail("invalid_step", "Invalid action contract"))?;
                let record_result = self
                    .action_contract(contract, &bounded)
                    .map(EngineResponse::ActionContract);
                self.workflow_finished(prepared, &request, &record_result, &bounded);
                let EngineResponse::ActionContract(mut value) = record_result? else {
                    return Err(saved_workflow::fail(
                        "invalid_step",
                        "Invalid action response",
                    ));
                };
                let effect = value["effect"].clone();
                let expectation = value["expectation"].clone();
                value["effect"] = Value::Null;
                let action: ActionResult = serde_json::from_value(value).map_err(|_| {
                    saved_workflow::fail("invalid_step", "Invalid native action result")
                })?;
                step_dispatched = action.dispatched;
                if action.dispatched {
                    last_mutation = Some(index);
                }
                let previous = std::mem::take(&mut authority);
                self.observation_store().retire(&previous);
                if action.requires_observation
                    || action.truncated != Some(false)
                    || action.elements.is_none()
                    || action.observation_id.is_none()
                    || action.post_read_error.is_some()
                {
                    if let Some(id) = &action.observation_id {
                        self.observation_store().retire(id);
                    }
                    return Err(EngineError::Remote {
                        code: action
                            .post_read_error
                            .unwrap_or_else(|| "successor_read_incomplete".into()),
                        message: "Batch input outcome requires observation; do not replay".into(),
                        outcome: Outcome::Unknown,
                    });
                }
                authority = action.observation_id.clone().unwrap_or_default();
                let mut result = json!({"action":action.action,"dispatched":action.dispatched,"effect":effect,"expectation":expectation});
                if expectation.get("result").is_some_and(|v| v != "met") {
                    result["_stopError"] = json!({"code":if expectation["result"]=="timeout"{"expectation_timeout"}else{"expectation_unmet"},"message":"The action was dispatched, but its expectation did not match; observe and do not replay","details":{"index":index,"expectation":expectation}});
                }
                Ok(result)
            })();
            match result {
                Ok(value) => {
                    let mut row = json!({"index":index,"type":kind,"status":if kind=="wait"{"waited"}else if kind=="capture"{"captured"}else{"dispatched"},"elapsedMs":step_started.elapsed().as_millis() as u64});
                    if let Some(values) = value.as_object() {
                        for (k, v) in values {
                            if k != "_stopError" {
                                row[k] = v.clone();
                            }
                        }
                    }
                    rows.push(row);
                    completed += 1;
                    if let Some(error) = value.get("_stopError") {
                        failed = Some(error.clone());
                        stopped_at = Some(index);
                    }
                }
                Err(error) => {
                    let uncertain = error.outcome() == Outcome::Unknown;
                    stopped_at = Some(index);
                    if uncertain {
                        last_mutation = Some(index);
                    }
                    let code = error.code().to_owned();
                    failed = Some(
                        json!({"code":code,"message":error.to_string(),"outcome":if uncertain{"unknown"}else if step_dispatched{"delivered_unverified"}else{"not_delivered"}}),
                    );
                    if let Some(details) = step_details {
                        failed.as_mut().expect("set")["details"] = details;
                    }
                    rows.push(json!({"index":index,"type":kind,"status":if uncertain{"failed_uncertain"}else if step_dispatched{"dispatched"}else{"failed"},"elapsedMs":step_started.elapsed().as_millis() as u64,"dispatched":if uncertain{Value::Null}else{json!(step_dispatched)},"error":failed}));
                }
            }
        }
        self.complete_native_batch(NativeBatchCompletion {
            args: &args,
            initial: &initial,
            control: &bounded,
            authority,
            rows,
            failed,
            completed,
            started,
            stopped_at,
            last_mutation,
            last_capture,
            total: steps.len(),
        })
    }
}
