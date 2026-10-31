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
            total,
        } = state;
        let final_capture = args
            .get("finalCapture")
            .filter(|v| !v.is_null() && **v != false);
        let mut output = json!({"status":if failed.is_some(){"stopped"}else{"completed"},"app":initial.app,"completedSteps":completed,"stepsCompleted":completed,"totalSteps":total,"stepsTotal":total,"error":failed,"stoppedAt":stopped_at,"notExecuted":rows.iter().filter(|r|r["status"]=="not_executed").map(|r|r["index"].clone()).collect::<Vec<_>>(),"durationMs":started.elapsed().as_millis() as u64,"elapsedMs":started.elapsed().as_millis() as u64,"requiresObservation":true,"observationId":Value::Null});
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
                match self.batch_capture(
                    if options.is_object() { options } else { args },
                    &initial.app,
                    control,
                ) {
                    Ok(capture) => {
                        self.observation_store().retire(&authority);
                        if let Some(id) = capture["observationId"].as_str() {
                            authority = id.into();
                            last_capture = Some((total, id.into()));
                        }
                        output["finalCapture"] = capture;
                    }
                    Err(error) => {
                        self.observation_store().retire(&authority);
                        output["finalCapture"] =
                            json!({"error":{"code":error.code(),"message":error.to_string()}});
                    }
                }
            }
        }
        let valid = last_capture
            .filter(|(index, id)| {
                last_mutation.is_none_or(|last| *index > last)
                    && control.check_before_dispatch().is_ok()
                    && self.observation_store().get(id).ok().is_some_and(|stored| {
                        self.interventions.validate(&stored.intervention).is_ok()
                            && self.require_operator(control, &stored.app).is_ok()
                    })
            })
            .map(|(_, id)| id);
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
        if let Some(id) = valid {
            if id != authority {
                self.observation_store().retire(&authority);
            }
            output["observationId"] = json!(id);
            output["requiresObservation"] = json!(false);
        } else {
            self.observation_store().retire(&authority);
        }
        output["steps"] = json!(rows);
        let events = self.focus_guard.take_session_events(control.session_id());
        if !events.is_empty() {
            output["focusGuardEvents"] = json!(events);
        }
        output["message"] = json!(if stopped_at.is_some() {
            "Stopped at the first refusal or unmet expectation. Later steps were not executed. Observe before deciding what to do and never replay automatically."
        } else {
            "Every step ran. Effects are observed changes, not proof of intent."
        });
        Ok(output)
    }
}
