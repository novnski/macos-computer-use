const MAX_WAIT_MS: u64 = 30_000;

fn validate_wait(condition: &WaitCondition, timeout_ms: u64) -> Result<(), EngineError> {
    let identifier = match condition {
        WaitCondition::ElementExists { identifier }
        | WaitCondition::ElementAbsent { identifier }
        | WaitCondition::ElementValue { identifier, .. } => identifier,
    };
    if identifier.is_empty() || identifier.len() > 256 || !(1..=MAX_WAIT_MS).contains(&timeout_ms) {
        return Err(EngineError::InvalidStep(
            "wait requires an identifier (1-256 bytes) and timeout_ms (1-30000)".to_string(),
        ));
    }
    if matches!(condition, WaitCondition::ElementValue { equals, .. } if equals.len() > 4096) {
        return Err(EngineError::InvalidStep(
            "wait value exceeds 4096 bytes".to_string(),
        ));
    }
    Ok(())
}

fn wait_matches(condition: &WaitCondition, elements: &[ObservedElement]) -> bool {
    let identifier = match condition {
        WaitCondition::ElementExists { identifier }
        | WaitCondition::ElementAbsent { identifier }
        | WaitCondition::ElementValue { identifier, .. } => identifier,
    };
    let mut matching = elements
        .iter()
        .filter(|row| row.identifier.as_ref() == Some(identifier));
    let first = matching.next();
    let unique = matching.next().is_none();
    match condition {
        WaitCondition::ElementExists { .. } => unique && first.is_some(),
        WaitCondition::ElementAbsent { .. } => first.is_none(),
        WaitCondition::ElementValue { equals, .. } => {
            unique
                && first.is_some_and(|row| {
                    if row.secure {
                        return false;
                    }
                    if let Some(fingerprint) = row.value_fingerprint {
                        // Public AX string values are capped. Match the existing private full-value
                        // fingerprint so a visible prefix cannot satisfy an exact-value condition.
                        use std::hash::{Hash, Hasher};
                        let mut hash = std::collections::hash_map::DefaultHasher::new();
                        equals.hash(&mut hash);
                        fingerprint == hash.finish()
                    } else {
                        row.value.as_ref() == Some(equals)
                    }
                })
        }
    }
}

impl LocalEngine {
    fn wait_checkpoint(
        &self,
        control: &RequestControl,
        app: &RunningApplication,
        intervention: &InterventionStatus,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.require_operator(control, app)?;
        self.interventions.validate(intervention)
    }

    fn wait_for_condition(
        &self,
        options: WaitOptions,
        control: &RequestControl,
    ) -> Result<WaitResult, EngineError> {
        validate_wait(&options.condition, options.timeout_ms)?;
        let started = Instant::now();
        let mut bounded = control.clone();
        let own_deadline = started + Duration::from_millis(options.timeout_ms);
        bounded.deadline = Some(
            control.deadline.map_or(own_deadline, |value| value.min(own_deadline)),
        );
        bounded.check_before_dispatch()?;
        self.operator.require_allowed(bounded.session_id(), None)?;
        let app = native::resolve_target(&options.target)?;
        self.require_operator(&bounded, &app)?;
        self.focus_guard.note_read_target(bounded.session_id(),&app);
        let intervention = self
            .interventions
            .finish(self.interventions.begin(app.pid), true);
        self.wait_with_app(
            &options.condition,
            options.timeout_ms,
            &app,
            &intervention,
            &bounded,
        )
        .map(|mut result| {
            result.elapsed_ms = started.elapsed().as_millis() as u64;
            result
        })
        .map_err(|error| bounded.check_before_dispatch().err().unwrap_or(error))
    }

    fn wait_with_app(
        &self,
        condition: &WaitCondition,
        timeout_ms: u64,
        app: &RunningApplication,
        intervention: &InterventionStatus,
        control: &RequestControl,
    ) -> Result<WaitResult, EngineError> {
        let started = Instant::now();
        let own_deadline = started + Duration::from_millis(timeout_ms);
        let deadline = control
            .deadline
            .map_or(own_deadline, |value| value.min(own_deadline));
        let options =
            ObserveOptions::bounded(AppTarget::Pid { pid: app.pid }, 2_000, 32).passive_only();
        let ttl = self.observation_store().ttl;
        let prior = Arc::new(Vec::new());
        let wait = SuccessorWait {
            control,
            app,
            intervention,
            lease: None,
        };
        let mut checks = 0;
        let mut reason = "timeout";
        loop {
            match self.wait_checkpoint(control, app, intervention) {
                Ok(()) => {}
                Err(EngineError::TimeoutBeforeDispatch) => break,
                Err(error) => return Err(error),
            }
            if Instant::now() >= deadline {
                break;
            }
            // Reuse the capped passive AX worker. A late reply cannot insert authority or input.
            let freshness_generation = self.structured.generation();
            let read_deadline = deadline.min(Instant::now() + Duration::from_millis(1_300));
            let read = self
                .bounded_successor_read(&options, ttl, read_deadline, &prior, &wait)
                .map_err(|error| {
                    self.wait_checkpoint(control, app, intervention).err().unwrap_or(error)
                });
            match read {
                Err(EngineError::TimeoutBeforeDispatch) => break,
                Err(error) => return Err(error),
                Ok(PassiveSuccessorRead::Completed(result)) => {
                    let (mut observation, complete) = (*result)?;
                    checks += 1;
                    if complete
                        && !observation.truncated
                        && !observation.truncated_by_time
                        && observation.app_unresponsive.is_none()
                        && wait_matches(condition, &observation.elements)
                    {
                        match self.wait_checkpoint(control, app, intervention) {
                            Ok(()) => {}
                            Err(EngineError::TimeoutBeforeDispatch) => break,
                            Err(error) => return Err(error),
                        }
                        observation.intervention = intervention.clone();
                        self.observation_store().insert(
                            observation.observation_id.clone(),
                            &observation,
                            options,
                            control.session_id(),
                            freshness_generation,
                        );
                        if let Err(error) =
                            self.wait_checkpoint(control, app, intervention)
                        {
                            self.observation_store().retire(&observation.observation_id);
                            if matches!(error, EngineError::TimeoutBeforeDispatch) {
                                break;
                            }
                            return Err(error);
                        }
                        return Ok(WaitResult {
                            met: true,
                            reason: "met".to_string(),
                            checks,
                            elapsed_ms: started.elapsed().as_millis() as u64,
                            observation_id: Some(observation.observation_id),
                            elements: Some(observation.elements),
                        });
                    }
                }
                Ok(PassiveSuccessorRead::Unavailable) => {
                    reason = "read_unavailable";
                    break;
                }
                Ok(PassiveSuccessorRead::Deadline) => {}
            }
            let quiet = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(50));
            if let Err(error) = self.successor_quiet_wait(quiet, control, app, intervention, None) {
                let error = self.wait_checkpoint(control, app, intervention).err().unwrap_or(error);
                if matches!(error, EngineError::TimeoutBeforeDispatch) {
                    break;
                }
                return Err(error);
            }
        }
        Ok(WaitResult {
            met: false,
            reason: reason.to_string(),
            checks,
            elapsed_ms: started.elapsed().as_millis() as u64,
            observation_id: None,
            elements: None,
        })
    }
}
