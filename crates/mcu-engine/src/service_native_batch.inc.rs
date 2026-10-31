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
            .ok_or_else(|| saved_workflow::fail("invalid_step", "A batch takes 1-50 steps"))?;
        let public = args["observationId"]
            .as_str()
            .ok_or_else(|| saved_workflow::fail("invalid_step", "observationId is required"))?;
        let initial = self.observation_store().get(public)?;
        if !initial.selector_tree_complete {
            return Err(saved_workflow::fail(
                "invalid_step",
                "Batch requires a complete initial observation",
            ));
        }
        self.require_operator(control, &initial.app)?;
        self.interventions.validate(&initial.intervention)?;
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
            if step["delivery"] == "foreground" || args["delivery"] == "foreground" {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Foreground leases are not allowed inside a batch",
                ));
            }
            if kind == "wait" && step["ms"].as_u64().is_none_or(|n| n > 60000) {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Batch wait ms must be 0-60000",
                ));
            }
            if step
                .get("durationMs")
                .is_some_and(|v| v.as_u64().is_none_or(|n| n > 10000))
                || step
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
        for (index, (mut step, selector, visual)) in normalized.into_iter().enumerate() {
            if failed.is_some() {
                rows.push(json!({"index":index,"type":step["type"],"status":"not_executed"}));
                continue;
            }
            let step_started = Instant::now();
            let kind = saved_workflow::text(&step, "type").to_owned();
            let mut step_dispatched = false;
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
                if let Some(selector) = selector {
                    let candidates = stored
                        .elements
                        .iter()
                        .filter(|r| {
                            r.role == selector.role
                                && if let Some(id) = selector.identifier.as_deref() {
                                    r.identifier.as_deref() == Some(id)
                                } else {
                                    r.identity_hash == selector.identity_hash
                                }
                        })
                        .collect::<Vec<_>>();
                    let [row] = candidates.as_slice() else {
                        return Err(saved_workflow::fail(
                            "element_changed",
                            "Original batch target no longer resolves uniquely",
                        ));
                    };
                    step["elementId"] = json!(row.id);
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
                if expectation.get("result").is_some_and(|v| v != "met") {
                    return Err(saved_workflow::fail(
                        "expectation_failed",
                        "The dispatched batch action's expectation did not match",
                    ));
                }
                Ok(
                    json!({"action":action.action,"dispatched":action.dispatched,"effect":effect,"expectation":expectation,"observationId":authority}),
                )
            })();
            match result {
                Ok(value) => {
                    let mut row = json!({"index":index,"type":kind,"status":"completed","ms":step_started.elapsed().as_millis() as u64});
                    if let Some(values) = value.as_object() {
                        for (k, v) in values {
                            row[k] = v.clone();
                        }
                    }
                    rows.push(row);
                    completed += 1;
                }
                Err(error) => {
                    let uncertain = error.outcome() == Outcome::Unknown;
                    let code = error.code().to_owned();
                    failed = Some(
                        json!({"code":code,"message":error.to_string(),"outcome":if uncertain{"unknown"}else if step_dispatched{"delivered_unverified"}else{"not_delivered"}}),
                    );
                    rows.push(json!({"index":index,"type":kind,"status":"failed","dispatched":if uncertain{Value::Null}else{json!(step_dispatched)},"error":failed}));
                    self.observation_store().retire(&authority);
                }
            }
        }
        let mut output = json!({"status":if failed.is_some(){"stopped"}else{"completed"},"completedSteps":completed,"totalSteps":steps.len(),"steps":rows,"error":failed,"durationMs":started.elapsed().as_millis() as u64,"requiresObservation":true});
        if failed.is_none() {
            if saved_workflow::flag(&args, "finalCapture", false) {
                match self.batch_capture(&args, &initial.app, &bounded) {
                    Ok(capture) => {
                        self.observation_store().retire(&authority);
                        output["observationId"] = capture["observationId"].clone();
                        output["finalCapture"] = capture;
                        output["requiresObservation"] = json!(false);
                    }
                    Err(error) => {
                        self.observation_store().retire(&authority);
                        output["status"] = json!("stopped");
                        output["error"] = json!({"code":error.code(),"message":error.to_string()});
                    }
                }
            } else {
                self.observation_store().retire(&authority);
            }
        }
        Ok(output)
    }
}
