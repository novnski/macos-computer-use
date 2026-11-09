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
        let initial = self.observation_store().get_for_pixel(public, control.session_id())?;
        if self.is_capture_only_authority(public, control)? {
            return Err(saved_workflow::fail(
                "invalid_batch",
                "A screenshot captureId authorizes one action, never a batch; observe first",
            ));
        }
        initial.require_coordinate_authority()?;
        if !initial.selector_tree_complete {
            return Err(saved_workflow::fail(
                "invalid_step",
                "Batch requires a complete initial observation",
            ));
        }
        self.require_operator(control, &initial.app)?;
        self.interventions.validate(&initial.intervention)?;
        self.structured.require_explicit_observation(
            control.session_id(), initial.app.pid, initial.freshness_generation,
        )?;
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
            let target = app.parse::<i32>().ok().filter(|pid| *pid > 0).map_or_else(
                || AppTarget::Query { query: app.into() },
                |pid| AppTarget::Pid { pid },
            );
            if native::resolve_target(&target)?.pid != initial.app.pid {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Batch app differs from the observed app",
                ));
            }
        }
        let normalized = self.prepare_batch_steps(&args, steps, &initial, window_id, public, control)?;
        let started = Instant::now();
        let mut bounded = control.clone();
        let budget = workflow_request_budget_ms(&EngineRequest::NativeBatch(args.clone()))
            .unwrap_or(65000)
            .saturating_sub(5000)
            .max(1);
        let deadline = started + Duration::from_millis(budget);
        bounded.deadline = Some(control.deadline.map_or(deadline, |d| d.min(deadline)));
        self.structured.require_explicit_observation(
            bounded.session_id(), initial.app.pid, initial.freshness_generation,
        )?;
        let mut authority = self.observation_store().begin_sequence(public, bounded.session_id())?;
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
        let mut pending_freshness = None;
        let mut last_effect_changed = false;
        let mut unconfirmed = None;
        for (index, (mut step, selector, visual)) in normalized.into_iter().enumerate() {
            if failed.is_some() || unconfirmed.is_some() {
                rows.push(json!({"index":index,"type":step["type"],"status":"not_executed"}));
                continue;
            }
            let step_started = Instant::now();
            let kind = saved_workflow::text(&step, "type").to_owned();
            let mut step_dispatched = false;
            let mut step_reserved = false;
            let mut step_details = None;
            let mut focused_target = None;
            let mut private_visual = BatchPrivateVisual::new(self, &bounded);
            let result = (|| -> Result<Value, EngineError> {
                bounded.check_before_dispatch()?;
                // A capture or hidden refresh may be newer than the plan. Only the original
                // generation can establish whether the caller's preplanned step is still valid.
                self.structured.require_explicit_observation(
                    bounded.session_id(), initial.app.pid, initial.freshness_generation,
                )?;
                let stored = self.observation_store().get(&authority)?;
                self.require_operator(&bounded, &stored.app)?;
                self.interventions.validate(&stored.intervention)?;
                if let Some(intent) = visual {
                    private_visual.refresh(&intent, &mut authority, &initial_authority, &mut step, &stored)?;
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
                #[cfg(target_os = "macos")]
                let stored = self.batch_maybe_refresh_target(
                    &initial, stored, &mut authority, selector.as_ref(), &step, &bounded,
                )?;
                self.structured.require_explicit_observation(
                    bounded.session_id(), initial.app.pid, initial.freshness_generation,
                )?;
                // Entry is not dispatch: cancellation/policy are still checked by the action.
                self.require_operator(&bounded, &stored.app)?;
                self.interventions.validate(&stored.intervention)?;
                bounded.check_before_dispatch()?;
                bounded.report_batch_step(index, steps.len(), &kind);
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
                    let capture = self.batch_capture(&step, &stored.app, &stored.intervention, &bounded)?;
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
                let request = if kind == "set_value" {
                    self.batch_set_value_request(&step, &authority, &stored, "Invalid batch action options")?
                } else {
                    let wire = self.batch_action_wire(&step, &args, &authority, &stored)?;
                    serde_json::from_value(wire).map_err(|_| {
                        saved_workflow::fail("invalid_step", "Invalid batch action options")
                    })?
                };
                let prepared = self.workflow_prepare(&request, &bounded);
                let mut common = batch_contract_options(&step, &args);
                self.batch_remap_expectation(&mut common, &initial, &authority)?;
                let contract: ActionContractOptions = serde_json::from_value(
                    json!({"request":request,"options":common}),
                )
                .map_err(|_| saved_workflow::fail("invalid_step", "Invalid action contract"))?;
                let original_identity = final_capture
                    .and_then(|_| native::late_app_identity(&stored.app).ok());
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
                    last_effect_changed = effect["kind"] == "changed";
                    if action.late_action.is_some() {
                        pending_freshness = None;
                    } else {
                        pending_freshness = Some(self.structured.reserve_generation());
                    }
                    step_reserved = true;
                    if step["target"] == "focused" {
                        focused_target = batch_focused_target(&stored, &action);
                    }
                }
                let previous = std::mem::take(&mut authority);
                self.observation_store().retire(&previous);
                if let Some(late) = action.late_action.as_ref() {
                    self.batch_late_checkpoint(&action, &stored, &bounded)?;
                    unconfirmed = Some(BatchUnconfirmed { identity: original_identity });
                    return Ok(json!({"action":action.action,"dispatched":true,"outcome":"unknown","replay":false,"result":{"lateAction":late}}));
                }
                if action.outcome.as_deref() == Some("unknown") {
                    if let Some(id) = &action.observation_id { self.observation_store().retire(id); }
                    return Err(EngineError::Structured {
                        code:"action_outcome_unknown".into(),
                        message:"Input remains unconfirmed; observe and do not replay".into(),
                        details:json!({"outcome":"unknown","replay":false,"postDispatch":action.dispatched}),
                    });
                }
                // A healthy adaptive cap is a completed dispatch, but grants no successor.
                // It can finish only a terminal batch with no unmet expectation: no later input
                // needs authority. An explicitly requested final paired capture is a fresh read.
                let terminal_healthy_cap = index + 1 == steps.len()
                    && action.dispatched
                    && action.requires_observation
                    && action.post_read_error.is_none()
                    && action.observation_id.is_none()
                    && action.elements.is_none()
                    && action.truncated.is_none()
                    && effect["settled"].as_bool() == Some(false)
                    && (matches!(effect["kind"].as_str(), Some("changed" | "no_visible_change"))
                        || (final_capture.is_some() && effect["scope"] == "full" && effect["kind"] == "unknown"))
                    && (expectation.is_null() || expectation["result"] == "met")
                    && expectation.get("skipped").is_none();
                if terminal_healthy_cap {
                    self.successor_checkpoint(&bounded, &stored.app, &stored.intervention, None)?;
                    return Ok(json!({"action":action.action,"dispatched":true,"effect":effect,"expectation":expectation}));
                }
                if action.requires_observation
                    || action.truncated != Some(false)
                    || action.elements.is_none()
                    || action.observation_id.is_none()
                    || action.post_read_error.is_some()
                {
                    // Metadata only: never copy target text, image bytes, or authority tokens.
                    step_details = Some(batch_incomplete_details(index, &action, &effect, &expectation));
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
                    rows.push(batch_success_row(index, &kind, step_started, &value, focused_target));
                    if unconfirmed.is_some() {
                        stopped_at = Some(index);
                    } else {
                        completed += 1;
                    }
                    if let Some(error) = value.get("_stopError") {
                        failed = Some(error.clone());
                        stopped_at = Some(index);
                    }
                }
                Err(error) => {
                    let uncertain = error.outcome() == Outcome::Unknown;
                    let late_error = batch_late_error(&error);
                    if late_error.is_some() {
                        step_dispatched = true;
                        pending_freshness = None;
                    }
                    stopped_at = Some(index);
                    if step_dispatched || (uncertain && kind != "wait" && kind != "capture") {
                        last_mutation = Some(index);
                        last_effect_changed = false;
                        if !step_reserved && late_error.is_none() {
                            pending_freshness = Some(self.structured.reserve_generation());
                        }
                    }
                    let code = error.code().to_owned();
                    failed = Some(
                        json!({"code":code,"message":error.to_string(),"outcome":if uncertain{"unknown"}else if step_dispatched{"delivered_unverified"}else{"not_delivered"}}),
                    );
                    if let Some(details) = batch_error_details(&error, step_details) {
                        failed.as_mut().expect("set")["details"] = details;
                    }
                    let mut row = json!({"index":index,"type":kind,"status":if step_dispatched{"dispatched"}else if uncertain{"failed_uncertain"}else{"failed"},"elapsedMs":step_started.elapsed().as_millis() as u64,"dispatched":if step_dispatched{json!(true)}else if uncertain{Value::Null}else{json!(false)},"error":failed});
                    if let Some(target) = focused_target {
                        row["result"]["focusedTarget"] = json!(target);
                    }
                    if let Some(late) = late_error {
                        row["result"]["lateAction"] = late;
                        row["outcome"] = json!("unknown");
                        row["replay"] = json!(false);
                    }
                    rows.push(row);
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
            pending_freshness,
            last_effect_changed,
            unconfirmed,
            total: steps.len(),
        })
    }
}
