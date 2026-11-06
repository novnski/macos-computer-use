fn validate_sequence(options: &SequenceOptions) -> Result<(), EngineError> {
    if options.steps.is_empty()
        || options.steps.len() > 32
        || !(1..=60_000).contains(&options.timeout_ms)
        || options.name.as_ref().is_some_and(|name| name.len() > 80)
    {
        return Err(EngineError::InvalidStep(
            "sequence requires 1-32 steps, timeout_ms (1-60000), and name up to 80 bytes"
                .to_string(),
        ));
    }
    for step in &options.steps {
        match step {
            SequenceStep::Native {
                request,
                identifier,
            } => {
                if !matches!(
                    request.as_ref(),
                    EngineRequest::Press(_)
                        | EngineRequest::Click(_)
                        | EngineRequest::MovePointer(_)
                        | EngineRequest::Scroll(_)
                        | EngineRequest::Drag(_)
                        | EngineRequest::AxAction(_)
                        | EngineRequest::SetValue(_)
                        | EngineRequest::SelectText(_)
                        | EngineRequest::InsertText(_)
                        | EngineRequest::TypeText(_)
                        | EngineRequest::PressKey(_)
                ) {
                    return Err(EngineError::InvalidStep(
                        "Native sequence steps allow input actions only".into(),
                    ));
                }
                if matches!(
                    request.as_ref(),
                    EngineRequest::Press(_)
                        | EngineRequest::Click(_)
                        | EngineRequest::MovePointer(_)
                        | EngineRequest::Scroll(_)
                        | EngineRequest::AxAction(_)
                        | EngineRequest::SetValue(_)
                        | EngineRequest::SelectText(_)
                        | EngineRequest::InsertText(_)
                ) && identifier
                    .as_ref()
                    .is_none_or(|s| s.is_empty() || s.len() > 256)
                {
                    return Err(EngineError::InvalidStep(
                        "Targeted native steps need an exact unique identifier".into(),
                    ));
                }
            }
            SequenceStep::Wait {
                condition,
                timeout_ms,
            } => validate_wait(condition, *timeout_ms)?,
            SequenceStep::Press { identifier }
            | SequenceStep::AxAction { identifier, .. }
            | SequenceStep::SetValue { identifier, .. }
                if identifier.is_empty() || identifier.len() > 256 =>
            {
                return Err(EngineError::InvalidStep(
                    "action identifier must be 1-256 bytes".to_string(),
                ));
            }
            SequenceStep::SetValue { text, .. } if text.len() > 16_384 => {
                return Err(EngineError::InvalidStep(
                    "set_value text exceeds 16384 bytes".to_string(),
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

fn sequence_element(stored: &StoredObservation, identifier: &str) -> Result<String, EngineError> {
    if !stored.selector_tree_complete {
        return Err(EngineError::InvalidStep(
            "action identifier requires a complete observation".to_string(),
        ));
    }
    let mut rows = stored
        .elements
        .iter()
        .filter(|row| row.identifier.as_deref() == Some(identifier));
    let Some(row) = rows.next() else {
        return Err(EngineError::ElementNotObserved);
    };
    if rows.next().is_some() {
        return Err(EngineError::InvalidStep(
            "action identifier is ambiguous".to_string(),
        ));
    }
    Ok(row.id.clone())
}

impl LocalEngine {
    fn run_sequence(
        &self,
        options: SequenceOptions,
        control: &RequestControl,
    ) -> Result<SequenceResult, EngineError> {
        validate_sequence(&options)?;
        let started = Instant::now();
        let mut bounded = control.clone();
        let own_deadline = started + Duration::from_millis(options.timeout_ms);
        bounded.deadline = Some(
            control
                .deadline
                .map_or(own_deadline, |value| value.min(own_deadline)),
        );
        bounded.check_before_dispatch()?;
        let stored = self.observation_store().get(&options.observation_id)?;
        self.require_operator(&bounded, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let mut authority = self
            .observation_store()
            .begin_sequence(&options.observation_id, bounded.session_id())?;
        let mut report = SequenceResult {
            run_id: Uuid::new_v4().to_string(),
            name: options.name,
            status: SequenceStatus::Completed,
            steps: Vec::new(),
            stopped_at: None,
            observation_id: None,
            elements: None,
            requires_observation: true,
            elapsed_ms: 0,
        };
        for (index, step) in options.steps.into_iter().enumerate() {
            let result = self.sequence_step(&authority, step, &bounded);
            // No internal authority survives a stopped run, including pre-dispatch refusals.
            self.observation_store().retire(&authority);
            let mut row = SequenceStepResult {
                index,
                status: "completed".to_string(),
                action: None,
                dispatched: Some(false),
                effect: None,
                error_code: None,
                message: None,
                wait_checks: None,
            };
            match result {
                Ok(SequenceStepOutcome::Action(action)) => {
                    let late = action.late_action.is_some();
                    let unknown = late || action.outcome.as_deref() == Some("unknown");
                    row.action = Some(action.action);
                    // ActionResult.dispatched only says the native request was attempted. This
                    // row reports delivery, so an explicitly unknown outcome stays None.
                    row.dispatched = (!unknown).then_some(action.dispatched);
                    if unknown {
                        // C5 raises the typed-late gate before its successor; a different
                        // explicitly unknown native result needs its own gate here.
                        if !late { self.structured.require_public_look_after(stored.app.pid); }
                        if let Some(id) = action.observation_id {
                            self.observation_store().retire(&id);
                        }
                        row.status = "uncertain".to_string();
                        row.error_code = action.post_read_error.clone().or_else(|| Some(if late {"accessibility_action_outcome_unknown"} else {"action_outcome_unknown"}.to_string()));
                        row.message = Some("Input remains unconfirmed; observe and do not replay".into());
                        report.status = SequenceStatus::Uncertain;
                    } else {
                        row.effect = action.effect;
                        // A successful native call can still return a limit/depth-truncated
                        // successor. It cannot authorize even the final step's handoff.
                        let complete = action.truncated == Some(false) && action.elements.is_some();
                        match (
                            action.requires_observation,
                            action.observation_id,
                            action.post_read_error,
                        ) {
                            (false, Some(id), None) if complete => {
                                authority = id;
                                report.elements = action.elements;
                            }
                            (_, id, error) => {
                                row.status = "uncertain".to_string();
                                row.error_code = error.or_else(|| {
                                    (action.truncated == Some(true))
                                        .then(|| "successor_read_incomplete".to_string())
                                });
                                report.status = SequenceStatus::Uncertain;
                                if let Some(id) = id {
                                    self.observation_store().retire(&id);
                                }
                            }
                        }
                    }
                }
                Ok(SequenceStepOutcome::Wait(wait)) => {
                    row.wait_checks = Some(wait.checks);
                    if let Some(id) = wait.observation_id.filter(|_| wait.met) {
                        authority = id;
                        report.elements = wait.elements;
                    } else {
                        row.status = "diverged".to_string();
                        row.error_code = Some(wait.reason);
                        report.status = SequenceStatus::Diverged;
                    }
                }
                Err(error) => {
                    if error.outcome() == Outcome::Unknown {
                        row.dispatched = None;
                    }
                    report.status = match error {
                        EngineError::CancelledBeforeDispatch => SequenceStatus::Cancelled,
                        EngineError::TimeoutBeforeDispatch => SequenceStatus::TimedOut,
                        _ if error.outcome() == Outcome::Unknown => SequenceStatus::Uncertain,
                        EngineError::OperatorPaused
                        | EngineError::AppStoppedByUser
                        | EngineError::UserInterventionRequiresObservation
                        | EngineError::UserInteractionActive(_) => SequenceStatus::Interrupted,
                        _ => SequenceStatus::Diverged,
                    };
                    row.status = "stopped".to_string();
                    row.error_code = Some(error.code().to_string());
                    // Native error strings can include user values; the bounded report keeps codes.
                }
            }
            let stopped = !matches!(report.status, SequenceStatus::Completed);
            report.steps.push(row);
            if stopped {
                self.observation_store().retire(&authority);
                report.stopped_at = Some(index);
                report.elements = None;
                break;
            }
        }
        if matches!(report.status, SequenceStatus::Completed) {
            report.observation_id = Some(authority);
            report.requires_observation = false;
        }
        report.elapsed_ms = started.elapsed().as_millis() as u64;
        Ok(report)
    }

    fn sequence_step(
        &self,
        authority: &str,
        step: SequenceStep,
        control: &RequestControl,
    ) -> Result<SequenceStepOutcome, EngineError> {
        control.check_before_dispatch()?;
        let stored = self.observation_store().get(authority)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        match step {
            SequenceStep::Native {
                request,
                identifier,
            } => {
                let mut request = serde_json::to_value(request)
                    .map_err(|_| EngineError::InvalidStep("Invalid native step".into()))?;
                request["observationId"] = serde_json::json!(authority);
                if let Some(identifier) = identifier {
                    request["elementId"] =
                        serde_json::json!(sequence_element(&stored, &identifier)?);
                }
                if request["method"] == "press_key" {
                    request["target"] = serde_json::Value::Null;
                }
                let request: EngineRequest = serde_json::from_value(request)
                    .map_err(|_| EngineError::InvalidStep("Invalid native step options".into()))?;
                self.workflow_native_action(request, control)
                    .map(|action| SequenceStepOutcome::Action(Box::new(action)))
            }
            SequenceStep::Press { identifier } => self
                .observed_action(
                    authority,
                    &sequence_element(&stored, &identifier)?,
                    ObservedAction::Press,
                    control,
                )
                .map(|action| SequenceStepOutcome::Action(Box::new(action))),
            SequenceStep::AxAction { identifier, action } => self
                .observed_action(
                    authority,
                    &sequence_element(&stored, &identifier)?,
                    action,
                    control,
                )
                .map(|action| SequenceStepOutcome::Action(Box::new(action))),
            SequenceStep::SetValue { identifier, text } => self
                .observed_set_value(
                    authority,
                    &sequence_element(&stored, &identifier)?,
                    &text,
                    control,
                )
                .map(|action| SequenceStepOutcome::Action(Box::new(action))),
            SequenceStep::Wait {
                condition,
                timeout_ms,
            } => {
                self.consume_observation(&stored, authority, control)?;
                self.wait_with_app(
                    &condition,
                    timeout_ms,
                    &stored.app,
                    &stored.intervention,
                    control,
                )
                .map_err(|error| control.check_before_dispatch().err().unwrap_or(error))
                .and_then(|wait| {
                    // A standalone wait reports an unmet deadline. In a sequence the enclosing
                    // run budget instead stops the report as timed_out, before any later step.
                    if let Err(error) = control.check_before_dispatch() {
                        if let Some(id) = &wait.observation_id {
                            self.observation_store().retire(id);
                        }
                        return Err(error);
                    }
                    Ok(wait)
                })
                .map(SequenceStepOutcome::Wait)
            }
        }
    }
}

enum SequenceStepOutcome {
    Action(Box<ActionResult>),
    Wait(WaitResult),
}
