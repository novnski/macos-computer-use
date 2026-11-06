// Preserve already-dispatched input while reporting the failure of the separate final read.
fn record_final_capture_error(
    output: &mut serde_json::Value,
    error: &EngineError,
    prior_input_dispatched: bool,
    earlier_step_failed: bool,
    unknown_late: bool,
) {
    let code = error.code();
    let message = error.to_string();
    output["finalCapture"] = serde_json::json!({"error":{"code":code,"message":message}});
    if !earlier_step_failed {
        output["status"] = serde_json::json!("stopped");
        output["error"] = serde_json::json!({
            "code":code,
            "message":format!("Final capture failed: {message}; observe before further input and never replay dispatched actions"),
            "outcome":if unknown_late {"unknown"} else if prior_input_dispatched {"delivered_unverified"} else {"not_delivered"},
            "details":{"phase":"finalCapture","priorInputDispatched":prior_input_dispatched,"replay":false},
        });
    }
}

struct NativeBatchCompletion<'a> {
    args: &'a serde_json::Value,
    initial: &'a StoredObservation,
    control: &'a RequestControl,
    authority: String,
    rows: Vec<serde_json::Value>,
    failed: Option<serde_json::Value>,
    completed: usize,
    started: Instant,
    stopped_at: Option<usize>,
    last_mutation: Option<usize>,
    last_capture: Option<(usize, String)>,
    pending_freshness: Option<u64>,
    last_effect_changed: bool,
    unconfirmed: Option<BatchUnconfirmed>,
    total: usize,
}
impl LocalEngine {
    fn complete_native_batch(
        &self,
        state: NativeBatchCompletion<'_>,
    ) -> Result<serde_json::Value, EngineError> {
        use serde_json::{Value, json};
        let NativeBatchCompletion {
            args,
            initial,
            control,
            mut authority,
            mut rows,
            failed,
            completed,
            started,
            stopped_at,
            last_mutation,
            mut last_capture,
            pending_freshness,
            last_effect_changed,
            unconfirmed,
            total,
        } = state;
        let unknown_late = unconfirmed.is_some();
        let final_capture = args
            .get("finalCapture")
            .filter(|v| !v.is_null() && **v != false);
        let mut output = json!({"status":if failed.is_some(){"stopped"}else if unknown_late{"unconfirmed"}else{"completed"},"app":initial.app,"completedSteps":completed,"stepsCompleted":completed,"totalSteps":total,"stepsTotal":total,"error":failed,"stoppedAt":stopped_at,"notExecuted":rows.iter().filter(|r|r["status"]=="not_executed").map(|r|r["index"].clone()).collect::<Vec<_>>(),"durationMs":started.elapsed().as_millis() as u64,"elapsedMs":started.elapsed().as_millis() as u64,"requiresObservation":true,"observationId":Value::Null});
        if unknown_late {
            output["outcome"] = json!("unknown");
            output["replay"] = json!(false);
        }
        if let Some(options) = final_capture {
            let code = failed
                .as_ref()
                .and_then(|e| e["code"].as_str())
                .unwrap_or("");
            let unreadable = failed.as_ref().is_some_and(|e| e["outcome"] == "unknown")
                || [
                    "operator_paused",
                    "app_stopped_by_user",
                    "cancelled",
                    "cancelled_after_dispatch",
                    "request_timeout",
                    "user_interaction_active",
                    "user_intervention_requires_observation",
                    "intervention_monitor_unavailable",
                    "app_terminated",
                    "application_not_found",
                    "app_changed",
                    "accessibility_not_allowed",
                    "accessibility_permission_required",
                    "consent_denied",
                    "security_dialog_protected",
                    "native_error",
                ]
                .contains(&code);
            if unreadable {
                output["finalCapture"] = json!({"skipped":code});
            } else {
                let capture_options = if options.is_object() { options } else { args };
                let result = if let Some(late) = &unconfirmed {
                    self.batch_late_capture(capture_options, initial, late.identity.as_ref(), control)
                } else {
                    self.batch_capture(capture_options, &initial.app, &initial.intervention, control)
                };
                match result {
                    Ok(capture) => {
                        self.observation_store().retire(&authority);
                        if let Some(id) = capture["observationId"].as_str() {
                            authority = id.into();
                            last_capture = Some((total, id.into()));
                            output["finalCapture"] = capture;
                        } else {
                            let error = saved_workflow::fail("successor_read_incomplete", "Final capture did not provide a fresh observation");
                            record_final_capture_error(&mut output, &error, last_mutation.is_some(), failed.is_some(), unknown_late);
                        }
                    }
                    Err(error) => {
                        self.observation_store().retire(&authority);
                        record_final_capture_error(&mut output, &error, last_mutation.is_some(), failed.is_some(), unknown_late);
                    }
                }
            }
        }
        let valid = match last_capture {
            Some((index, id)) if last_mutation.is_none_or(|last| index > last) => {
                let checked = control.check_before_dispatch().and_then(|()| {
                    let stored = self.observation_store().get(&id)?;
                    if stored.owner_session != control.session_id() {
                        return Err(EngineError::StaleObservation);
                    }
                    self.interventions.validate(&stored.intervention)?;
                    self.require_operator(control, &stored.app)?;
                    if let Some(late) = &unconfirmed {
                        let identity = late.identity.as_ref().ok_or_else(|| saved_workflow::fail("process_identity_unavailable_or_changed", "The original app identity is unavailable"))?;
                        native::validate_late_app_identity(identity)?;
                    }
                    Ok(())
                });
                match checked {
                    Ok(()) => Some(id),
                    Err(error) => {
                        if final_capture.is_some()
                            && output["finalCapture"]["observationId"].as_str() == Some(id.as_str())
                        {
                            if unknown_late {
                                let alias = output["finalCapture"]["screenshot"]["captureId"].as_str().map(str::to_owned);
                                self.discard_perception_publication(&id, alias.as_deref(), control);
                            } else {
                                self.observation_store().retire(&id);
                            }
                            // Replacing the capture object discards its image and invalid authority.
                            record_final_capture_error(&mut output, &error, last_mutation.is_some(), failed.is_some(), unknown_late);
                        }
                        None
                    }
                }
            }
            _ => None,
        };
        for row in &mut rows {
            if row["type"] == "capture" && row["status"] == "captured" {
                let id = row["capture"]["observationId"].as_str().map(str::to_owned);
                let remains = id.as_ref() == valid.as_ref();
                row["observationValid"] = json!(remains);
                if !remains {
                    if let Some(id) = id {
                        self.observation_store().retire(&id);
                    }
                    let _ = row["capture"]
                        .as_object_mut()
                        .map(|c| c.remove("observationId"));
                }
            }
        }
        let mut has_public_look = valid.is_some();
        if let Some(id) = valid {
            if id != authority {
                self.observation_store().retire(&authority);
            }
            // The body shows this ID beside its paired capture, the ID the server acknowledges.
            self.observation_store().mark_paired_public(&id, control.session_id());
            output["observationId"] = json!(id);
            output["requiresObservation"] = json!(false);
        } else {
            self.observation_store().retire(&authority);
        }
        if unknown_late && let Err(error) = self.batch_late_post_dispatch(initial, control) {
            if let Some(id) = output["finalCapture"]["observationId"].as_str().map(str::to_owned) {
                let alias = output["finalCapture"]["screenshot"]["captureId"].as_str().map(str::to_owned);
                self.discard_perception_publication(&id, alias.as_deref(), control);
            }
            if final_capture.is_some() {
                output["finalCapture"] = json!({"error":{"code":error.code(),"message":error.to_string()}});
            }
            output["status"] = json!("stopped");
            output["observationId"] = Value::Null;
            output["requiresObservation"] = json!(true);
            output["error"] = json!({"code":error.code(),"message":format!("AXPress was attempted and remains unconfirmed; do not replay: {error}"),"outcome":"unknown","details":{"postDispatch":true,"replay":false,"requiresObservation":true,"followupCode":error.code(),"lateAction":stopped_at.and_then(|index| rows.get(index)).map(|row| row["result"]["lateAction"].clone())}});
            has_public_look = false;
        }
        // Reserve after each mutation, activate only when this outcome requires a new look.
        // A capture after the last mutation already carries this generation or newer.
        if let Some(generation) = pending_freshness
            && (failed.is_some() || unknown_late || output["status"] == "stopped"
                || (last_mutation.is_some() && !has_public_look && !last_effect_changed))
        {
            self.structured.require_public_look_at_least(initial.app.pid, generation);
        }
        output["steps"] = json!(rows);
        let events = self.focus_guard.take_session_events(control.session_id());
        if !events.is_empty() {
            output["focusGuardEvents"] = json!(events);
        }
        output["message"] = json!(if unknown_late && output["status"] == "stopped" {
            "AXPress was dispatched but remains unconfirmed; processing stopped. Observe before deciding and never replay the press."
        } else if unknown_late {
            "AXPress was dispatched but remains unconfirmed. Later steps were not executed. Inspect the final capture or observe before deciding; never replay the press."
        } else if stopped_at.is_some() {
            "Stopped at the first refusal or unmet expectation. Later steps were not executed. Observe before deciding what to do and never replay automatically."
        } else if output["status"] == "stopped" {
            "The requested final capture failed. Observe before further input; never replay dispatched actions."
        } else {
            "Every step ran. Effects are observed changes, not proof of intent."
        });
        Ok(output)
    }
}

// Batch keeps uncertain delivery distinct from an ordinary failed step.
// Only newly-created implicit OCR observations are owned by this step. The exact-ID
// cleanup does not touch retained screenshots or a competing observation family.
struct BatchPrivateVisual<'a> {
    engine: &'a LocalEngine,
    control: &'a RequestControl,
    id: Option<String>,
}
impl<'a> BatchPrivateVisual<'a> {
    fn new(engine: &'a LocalEngine, control: &'a RequestControl) -> Self {
        Self { engine, control, id: None }
    }
    fn refresh(
        &mut self,
        intent: &serde_json::Value,
        authority: &mut String,
        initial: &str,
        step: &mut serde_json::Value,
        stored: &StoredObservation,
    ) -> Result<(), EngineError> {
        let previous = authority.clone();
        self.engine.batch_visual_target(intent, authority, initial, step, stored, self.control)?;
        if *authority != previous {
            self.id = Some(authority.clone());
        }
        Ok(())
    }
}
impl Drop for BatchPrivateVisual<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id.as_deref() {
            self.engine.discard_perception_publication(id, None, self.control);
        }
    }
}

struct BatchUnconfirmed {
    identity: Option<system::AppIdentity>,
}

fn batch_contract_options(step: &serde_json::Value, args: &serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
    let mut common = serde_json::Map::new();
    for key in ["expect", "settleMs", "effect", "summary"] {
        if let Some(value) = step.get(key).or(args.get(key)) {
            common.insert(key.into(), value.clone());
        }
    }
    if step.get("delivery").or(args.get("delivery")).is_some_and(|value| value == "foreground") {
        common.insert("requireFrontmost".into(), serde_json::json!(true));
    }
    common
}

fn batch_success_row(index: usize, kind: &str, started: Instant, value: &serde_json::Value, focused: Option<serde_json::Value>) -> serde_json::Value {
    use serde_json::json;
    let mut row = json!({"index":index,"type":kind,"status":if kind=="wait"{"waited"}else if kind=="capture"{"captured"}else{"dispatched"},"elapsedMs":started.elapsed().as_millis() as u64});
    if let Some(values) = value.as_object() {
        for (key, value) in values {
            if key != "_stopError" { row[key] = value.clone(); }
        }
    }
    if let Some(target) = focused { row["result"]["focusedTarget"] = json!(target); }
    row
}

fn batch_incomplete_details(index: usize, action: &ActionResult, effect: &serde_json::Value, expectation: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "index":index,
        "requiresObservation":action.requires_observation,
        "truncated":action.truncated,
        "hasObservationId":action.observation_id.is_some(),
        "hasElements":action.elements.is_some(),
        "postReadError":action.post_read_error.as_deref(),
        "effectKind":effect["kind"].as_str(),
        "effectSettled":effect["settled"].as_bool(),
        "effectSettleMs":effect["settleMs"].as_u64(),
        "expectationResult":expectation["result"].as_str(),
        "expectationSkipped":expectation["skipped"].as_str(),
    })
}

fn batch_late_error(error: &EngineError) -> Option<serde_json::Value> {
    let details = error.details()?;
    if details["postDispatch"] != true || details["outcome"] != "unknown" || details["replay"] != false {
        return None;
    }
    let late: LateAction = serde_json::from_value(details.get("lateAction")?.clone()).ok()?;
    if late.action != "AXPress" || late.ax_error != -25204 { return None; }
    serde_json::to_value(late).ok()
}

fn batch_error_details(error: &EngineError, extra: Option<serde_json::Value>) -> Option<serde_json::Value> {
    use serde_json::{Value, json};
    let mut details = error.details().cloned().unwrap_or_else(|| json!({}));
    if !details.is_object() { details = json!({"cause":details}); }
    if let Some(Value::Object(extra)) = extra {
        let object = details.as_object_mut().expect("object");
        for (key, value) in extra { object.entry(key).or_insert(value); }
    }
    (!details.as_object().expect("object").is_empty()).then_some(details)
}

impl LocalEngine {
    fn batch_remap_expectation(
        &self,
        common: &mut serde_json::Map<String, serde_json::Value>,
        initial: &StoredObservation,
        authority: &str,
    ) -> Result<(), EngineError> {
        if let Some(id) = common.get("expect").and_then(|value| value["elementId"].as_str()) {
            let old = initial.elements.iter().find(|row| row.id == id).ok_or(EngineError::ElementNotObserved)?;
            let current = self.observation_store().get(authority)?;
            let matches = current.elements.iter().filter(|row| {
                row.role == old.role && if old.identifier.is_some() {
                    row.identifier == old.identifier
                } else {
                    row.identity_hash == old.identity_hash
                }
            }).collect::<Vec<_>>();
            let [row] = matches.as_slice() else {
                return Err(saved_workflow::fail("invalid_expectation", "Batch expectation target is no longer unique"));
            };
            common.get_mut("expect").expect("found")["elementId"] = serde_json::json!(row.id);
        }
        Ok(())
    }

    fn batch_late_post_dispatch(&self, stored: &StoredObservation, control: &RequestControl) -> Result<(), EngineError> {
        control.check_after_dispatch()?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)
    }

    fn batch_late_checkpoint(&self, action: &ActionResult, stored: &StoredObservation, control: &RequestControl) -> Result<(), EngineError> {
        let late = action.late_action.as_ref().ok_or_else(|| saved_workflow::fail("invalid_late_action", "Missing late action marker"))?;
        if let Some(id) = &action.observation_id { self.observation_store().retire(id); }
        if !action.dispatched || late.action != "AXPress" || late.ax_error != -25204 {
            return Err(EngineError::Remote { code:"invalid_late_action".into(), message:"Invalid late action result; do not replay".into(), outcome:Outcome::Unknown });
        }
        self.batch_late_post_dispatch(stored, control)
            .map_err(|error| EngineError::Structured {
                code:error.code().into(),
                message:format!("Input was attempted but is unconfirmed; do not replay: {error}"),
                details:serde_json::json!({"outcome":"unknown","replay":false,"requiresObservation":true,"postDispatch":true,"followupCode":error.code(),"lateAction":late}),
            })
    }

    fn batch_late_capture(
        &self,
        options: &serde_json::Value,
        initial: &StoredObservation,
        identity: Option<&system::AppIdentity>,
        control: &RequestControl,
    ) -> Result<serde_json::Value, EngineError> {
        let identity = identity.ok_or_else(|| saved_workflow::fail("process_identity_unavailable_or_changed", "The original app identity is unavailable; no final capture authority was issued"))?;
        native::validate_late_app_identity(identity)?;
        let capture = self.batch_capture(options, &initial.app, &initial.intervention, control)?;
        if let Err(error) = native::validate_late_app_identity(identity) {
            if let Some(id) = capture["observationId"].as_str() {
                self.discard_perception_publication(id, capture["screenshot"]["captureId"].as_str(), control);
            }
            return Err(error);
        }
        Ok(capture)
    }
}
