use super::actions::StepOutcome;
use super::{fail, flag, number, text};
use crate::*;
use serde_json::{Value, json};
impl LocalEngine {
    pub(super) fn prepare_workflow_expectation(
        &self,
        step: &Value,
        element: Option<&ObservedElement>,
        options: &Value,
        control: &RequestControl,
    ) -> Result<Option<(CompatibilityWaitOptions, CompatibilityWaitSeed)>, EngineError> {
        let mut conditions = step["expect"]["conditions"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if step["expect"]["target"].is_object() {
            let element = element.ok_or_else(|| {
                fail(
                    "workflow_invalid",
                    "Target expectation requires a resolved AX control",
                )
            })?;
            let mut filter = json!({"role":element.role,"exact":true});
            if let Some(identifier) = element.identifier.as_ref() {
                filter["identifier"] = json!(identifier);
            } else if let Some(title) = element.title.as_ref() {
                filter["title"] = json!(title);
            }
            for key in ["value", "title"] {
                if let Some(value) = step["expect"]["target"].get(key) {
                    filter[key] = value.clone();
                }
            }
            conditions.push(json!({"kind":"element","state":"appears","match":filter}));
        }
        if conditions.is_empty() {
            return Ok(None);
        }
        let wait:CompatibilityWaitOptions=serde_json::from_value(json!({"target":{"kind":"query","query":step["app"]},"conditions":conditions,"mode":"all","timeoutMs":number(&step["expect"],"timeoutMs",number(step,"timeoutMs",number(options,"stepTimeoutMs",5000))).min(120000),"observe":false})).map_err(|_|fail("workflow_invalid","Invalid expectation conditions"))?;
        let seed = self.prepare_compatibility_wait(&wait, control)?;
        Ok(Some((wait, seed)))
    }
    pub(super) fn finish_workflow_expectation(
        &self,
        expected: Option<(CompatibilityWaitOptions, CompatibilityWaitSeed)>,
        control: &RequestControl,
    ) -> Result<bool, EngineError> {
        let Some((options, seed)) = expected else {
            return Ok(false);
        };
        let result = self
            .finish_compatibility_wait(options, seed, control)
            .map_err(|error| {
                if error.code() == "wait_timeout" {
                    fail(
                        "expectation_failed",
                        "Input was dispatched, but its expectation did not match",
                    )
                } else {
                    error
                }
            })?;
        let result = serde_json::to_value(result)
            .map_err(|_| fail("expectation_failed", "Cannot encode expectation result"))?;
        if result["matched"] == true || result["met"] == true {
            Ok(true)
        } else {
            Err(fail(
                "expectation_failed",
                "Input was dispatched, but its expectation did not match",
            ))
        }
    }
    pub(crate) fn replay_workflow(
        &self,
        steps: &[Value],
        name: &str,
        options: &Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        if steps.len() > 500 {
            return Err(fail(
                "workflow_invalid",
                "At most 500 workflow steps are allowed",
            ));
        }
        let started = Instant::now();
        let mut rows = Vec::new();
        let mut caches = Vec::new();
        let mut unverified = Vec::new();
        let mut focus_guard_events = Vec::new();
        let first = number(options, "fromStep", 1).max(1);
        let mut report = json!({"ok":true,"workflow":name,"status":"completed","completedSteps":0,"totalSteps":steps.len(),"steps":[],"unverifiedSteps":[],"cacheUpdates":[],"durationMs":0});
        for (index, step) in steps.iter().enumerate() {
            if index + 1 < (first as usize) {
                continue;
            }
            let step_started = Instant::now();
            let mut step_focus_events = Vec::new();
            let result = (|| {
                control.check_before_dispatch()?;
                self.operator.require_allowed(control.session_id(), None)?;
                if flag(step, "secret", false) {
                    return Err(fail(
                        "secret_required",
                        "This step requires the user to enter a secret; no value was dispatched",
                    ));
                }
                let outcome = if text(step, "do") == "wait" {
                    let expected =
                        self.prepare_workflow_expectation(step, None, options, control)?;
                    let focus_guard_events = self.workflow_wait(
                        step,
                        step.get("conditions").unwrap_or(&json!([])),
                        text(step, "mode") != "all",
                        number(step, "timeoutMs", number(options, "stepTimeoutMs", 5000)),
                        control,
                    )?;
                    step_focus_events.extend(focus_guard_events.clone());
                    self.finish_workflow_expectation(expected, control)?;
                    StepOutcome {
                        resolved: None,
                        effect: None,
                        verified: true,
                        focus_guard_events,
                    }
                } else {
                    self.workflow_step_action(step, options, control, &mut step_focus_events)?
                };
                let verified = outcome.verified;
                Ok((outcome, verified))
            })();
            match result {
                Ok((outcome, verified)) => {
                    let mut row = json!({"id":step["id"],"summary":step["summary"].as_str().unwrap_or(text(step,"do")),"do":step["do"],"verified":verified,"ms":step_started.elapsed().as_millis() as u64});
                    if let Some(resolved) = outcome.resolved {
                        row["resolution"] = json!({"strategy":resolved.strategy,"cache":resolved.cache_state,"windowFallback":resolved.window_fallback});
                        if !resolved.cache.is_null() {
                            caches.push(json!({"id":step["id"],"cache":resolved.cache}));
                        }
                        self.observation_store()
                            .retire(&resolved.observation.observation_id);
                    }
                    if let Some(effect) = outcome.effect {
                        row["effect"] = json!(effect);
                    }
                    let step_events = if step_focus_events.is_empty() {
                        outcome.focus_guard_events
                    } else {
                        step_focus_events
                    };
                    if !step_events.is_empty() {
                        row["focusGuardEvents"] = json!(step_events);
                        focus_guard_events.extend(step_events);
                    }
                    if !verified {
                        unverified.push(step["id"].clone());
                    }
                    rows.push(row);
                }
                Err(error) => {
                    if !step_focus_events.is_empty() {
                        report["stoppedFocusGuardEvents"] = json!(step_focus_events);
                        focus_guard_events.extend(step_focus_events);
                    }
                    let status = if error.outcome() == Outcome::Unknown {
                        "uncertain"
                    } else if matches!(error, EngineError::CancelledBeforeDispatch) {
                        "cancelled"
                    } else if error.code() == "secret_required" {
                        "needs_user"
                    } else if [
                        "operator_paused",
                        "app_stopped_by_user",
                        "user_interaction_active",
                        "user_intervention_requires_observation",
                    ]
                    .contains(&error.code())
                    {
                        "interrupted"
                    } else {
                        "diverged"
                    };
                    report["ok"] = json!(false);
                    report["status"] = json!(status);
                    report["code"] = json!(error.code());
                    report["message"] = json!(error.to_string());
                    report["stoppedAt"] = json!({"id":step["id"],"index":index,"summary":step["summary"],"do":step["do"],"target":step["target"]});
                    report["expected"] = step["expect"].clone();
                    // Never run an observation after cancellation, user Stop, or an uncertain
                    // dispatch: the agent must make that fresh decision explicitly.
                    report["observed"] = Value::Null;
                    if status == "diverged"
                        && [
                            "target_not_found",
                            "target_ambiguous",
                            "window_not_found",
                            "focus_mismatch",
                            "expectation_failed",
                            "wait_timeout",
                        ]
                        .contains(&error.code())
                    {
                        match self.guarded_observe(
                            ObserveOptions::bounded(
                                AppTarget::Query {
                                    query: text(step, "app").into(),
                                },
                                2000,
                                32,
                            ),
                            control,
                        ) {
                            Ok(observation) => {
                                let role = step["target"]["role"].as_str();
                                report["observed"] = json!({"windows":observation.windows.iter().map(|w|&w.title).collect::<Vec<_>>(),"elements":observation.elements.iter().filter(|r|role.is_none_or(|role|r.role.as_deref()==Some(role))||r.role.as_deref()==Some("AXStaticText")).take(20).map(|r|json!({"role":r.role,"title":r.title,"value":if r.secure{Value::Null}else{json!(r.value)},"identifier":r.identifier})).collect::<Vec<_>>()});
                                self.observation_store().retire(&observation.observation_id);
                            }
                            Err(observation_error) => {
                                report["observationError"] =
                                    json!({"code":observation_error.code()})
                            }
                        }
                    }
                    report["handoff"] = json!(format!(
                        "Replay stopped at step {} ({}). Observe the app and continue yourself; do not replay uncertain input.",
                        step["id"],
                        text(step, "do")
                    ));
                    break;
                }
            }
        }
        report["completedSteps"] = json!(rows.len());
        report["steps"] = json!(rows);
        report["cacheUpdates"] = json!(caches);
        report["unverifiedSteps"] = json!(unverified);
        report["durationMs"] = json!(started.elapsed().as_millis() as u64);
        if !focus_guard_events.is_empty() {
            report["focusGuardEvents"] = json!(focus_guard_events);
        }
        Ok(report)
    }
    pub(super) fn workflow_wait(
        &self,
        step: &Value,
        conditions: &Value,
        any: bool,
        timeout: u64,
        control: &RequestControl,
    ) -> Result<Vec<Value>, EngineError> {
        let conditions = conditions
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 16)
            .ok_or_else(|| fail("invalid_condition", "Wait needs 1-16 conditions"))?;
        // CompatibilityWait is the production wait engine, including AX notification,
        // application, file and visual-settle contracts. Keep all wait semantics in its owner.
        let wire = json!({"method":"compatibility_wait","target":{"kind":"query","query":step["app"]},"conditions":conditions,"mode":if any{"any"}else{"all"},"timeoutMs":timeout.min(120000),"observe":false});
        let request: EngineRequest = serde_json::from_value(wire).map_err(|_| {
            fail(
                "invalid_condition",
                "Wait conditions do not match the native wait contract",
            )
        })?;
        let response = self.handle_controlled(request, TraceContext::root(), control.clone())?;
        let response = serde_json::to_value(response)
            .map_err(|_| fail("wait_failed", "Could not serialize wait result"))?;
        let result = &response["data"];
        if result["matched"] == true || result["met"] == true {
            Ok(result["focusGuardEvents"]
                .as_array()
                .cloned()
                .unwrap_or_default())
        } else {
            Err(fail(
                "wait_timeout",
                "The recorded wait did not match before its deadline",
            ))
        }
    }
}
