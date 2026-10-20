struct SuccessorRead<'a> {
    before: Option<&'a [ObservedElement]>,
    settle_cap: Duration,
    control: &'a RequestControl,
    intervention: &'a InterventionStatus,
    lease: Option<&'a foreground::ForegroundLease>,
}

impl LocalEngine {
    fn require_operator(
        &self,
        control: &RequestControl,
        app: &RunningApplication,
    ) -> Result<(), EngineError> {
        let key = native::target_key(app);
        self.operator
            .require_allowed(control.session_id(), key.as_deref())
    }

    fn guarded_capture(
        &self,
        options: CaptureOptions,
        control: &RequestControl,
    ) -> Result<ScreenCapture, EngineError> {
        self.operator
            .require_allowed(control.session_id(), None)?;
        let app = native::resolve_target(&options.target)?;
        self.require_operator(control, &app)?;
        native::capture(&CaptureOptions {
            target: AppTarget::Pid { pid: app.pid },
        })
    }

    fn action_successor(
        &self,
        stored: &StoredObservation,
        result: ActionResult,
        control: &RequestControl,
        lease: Option<&foreground::ForegroundLease>,
    ) -> Result<ActionResult, EngineError> {
        self.action_successor_for(
            &stored.app,
            stored.options.limit,
            stored.options.max_depth,
            result,
            SuccessorRead {
                before: Some(&stored.elements),
                settle_cap: Duration::ZERO,
                control,
                intervention: &stored.intervention,
                lease,
            },
        )
    }

    fn settled_action_successor(
        &self,
        stored: &StoredObservation,
        result: ActionResult,
        control: &RequestControl,
        lease: Option<&foreground::ForegroundLease>,
    ) -> Result<ActionResult, EngineError> {
        self.action_successor_for(
            &stored.app,
            stored.options.limit,
            stored.options.max_depth,
            result,
            SuccessorRead {
                before: Some(&stored.elements),
                settle_cap: Duration::from_millis(1_300),
                control,
                intervention: &stored.intervention,
                lease,
            },
        )
    }

    fn successor_checkpoint(
        &self,
        control: &RequestControl,
        app: &RunningApplication,
        intervention: &InterventionStatus,
        lease: Option<&foreground::ForegroundLease>,
    ) -> Result<(), EngineError> {
        control.check_after_dispatch()?;
        self.require_operator(control, app).map_err(|error| {
            if lease.is_some() {
                EngineError::ForegroundLeaseInterrupted(error.code().to_string())
            } else {
                EngineError::SuccessorInterrupted(error.code().to_string())
            }
        })?;
        if let Some(lease) = lease {
            lease.checkpoint().map_err(|error| {
                EngineError::ForegroundLeaseInterrupted(error.code().to_string())
            })?;
        }
        self.interventions
            .validate(intervention)
            .map_err(|error| EngineError::SuccessorInterrupted(error.code().to_string()))
    }

    fn successor_quiet_wait(
        &self,
        duration: Duration,
        control: &RequestControl,
        app: &RunningApplication,
        intervention: &InterventionStatus,
        lease: Option<&foreground::ForegroundLease>,
    ) -> Result<(), EngineError> {
        let until = Instant::now() + duration;
        loop {
            self.successor_checkpoint(control, app, intervention, lease)?;
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(());
            }
            std::thread::sleep(remaining.min(Duration::from_millis(25)));
        }
    }

    fn action_successor_for(
        &self,
        app: &RunningApplication,
        limit: usize,
        max_depth: usize,
        mut result: ActionResult,
        read: SuccessorRead<'_>,
    ) -> Result<ActionResult, EngineError> {
        let SuccessorRead {
            before,
            settle_cap,
            control,
            intervention,
            lease,
        } = read;
        let next_options = ObserveOptions::bounded(
            AppTarget::Pid { pid: app.pid },
            limit,
            max_depth,
        );
        let ttl = { self.observation_store().ttl };
        let intervention_read = self.interventions.begin(app.pid);
        let started = Instant::now();
        let deadline = started + settle_cap;
        let mut selected = None;
        let mut post_read_error = None;
        let mut reads = 0_u8;
        loop {
            self.successor_checkpoint(control, app, intervention, lease)?;
            reads = reads.saturating_add(1);
            match native::observe(
                &next_options,
                Uuid::new_v4().to_string(),
                ttl,
                Some(control),
            ) {
                Ok(observation) => {
                    self.successor_checkpoint(control, app, intervention, lease)?;
                    let changed = before
                        .is_some_and(|before| successor_settle_changed(before, &observation.elements));
                    selected = Some(observation);
                    if changed || settle_cap.is_zero() || Instant::now() >= deadline {
                        break;
                    }
                }
                Err(error) => {
                    self.successor_checkpoint(control, app, intervention, lease)?;
                    post_read_error = Some(error.code().to_string());
                    break;
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            let quiet = if reads == 1 {
                Duration::from_millis(650)
            } else {
                Duration::from_millis(75)
            };
            self.successor_quiet_wait(
                quiet.min(remaining),
                control,
                app,
                intervention,
                lease,
            )?;
        }
        if let Some(mut observation) = selected {
            observation.intervention = self.interventions.finish(intervention_read, true);
            if observation.intervention.requires_requery {
                return Err(EngineError::SuccessorInterrupted(
                    "user_intervention_requires_observation".to_string(),
                ));
            }
            self.successor_checkpoint(control, app, &observation.intervention, lease)?;
            let settle_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
            if let Some(before) = before {
                let settle_changed = successor_settle_changed(before, &observation.elements);
                let changed = classify_effect(before, &observation.elements, settle_ms, false);
                result.effect = Some(ActionEffect {
                    settled: settle_cap.is_zero() || settle_changed,
                    ..changed
                });
            }
            result.requires_observation = false;
            result.observation_id = Some(observation.observation_id.clone());
            result.expires_in_ms = Some(observation.expires_in_ms);
            result.elements = Some(observation.elements.clone());
            result.truncated = Some(observation.truncated);
            result.intervention = Some(observation.intervention.clone());
            result.post_read_error = post_read_error;
            self.successor_checkpoint(control, app, &observation.intervention, lease)?;
            self.observation_store().insert(
                observation.observation_id.clone(),
                &observation,
                next_options,
            );
            if let Err(error) = self.successor_checkpoint(control, app, &observation.intervention, lease) {
                self.observation_store().retire(&observation.observation_id);
                return Err(error);
            }
        } else {
            let _ = self.interventions.finish(intervention_read, false);
            // The action already returned success. A failed paired read cannot turn it into a
            // replayable error or claim that its effect is known.
            result.post_read_error = post_read_error;
            self.successor_checkpoint(control, app, intervention, lease)?;
        }
        Ok(result)
    }

    fn consume_observation(
        &self,
        stored: &StoredObservation,
        observation_id: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        if self.observation_store().consume(observation_id) {
            self.distractions.note_action(
                control.session_id(),
                stored.app.pid,
                native::on_screen_window_ids(),
            );
            Ok(())
        } else {
            Err(EngineError::StaleObservation)
        }
    }

    fn guarded_observe(
        &self,
        options: ObserveOptions,
        control: &RequestControl,
    ) -> Result<Observation, EngineError> {
        self.operator
            .require_allowed(control.session_id(), None)?;
        let observation_id = Uuid::new_v4().to_string();
        let ttl = { self.observation_store().ttl };
        let resolved = native::resolve_target(&options.target)?;
        self.require_operator(control, &resolved)?;
        let include_blockers = options.include_blockers;
        let options = ObserveOptions::bounded(
            AppTarget::Pid { pid: resolved.pid },
            options.limit,
            options.max_depth,
        )
        .with_blockers(include_blockers);
        let intervention_read = self.interventions.begin(resolved.pid);
        match native::observe(&options, observation_id, ttl, Some(control)) {
            Ok(mut observation) => {
                observation.intervention = self.interventions.finish(intervention_read, true);
                self.attach_distractions(control.session_id(), &mut observation);
                self.observation_store().insert(
                    observation.observation_id.clone(),
                    &observation,
                    options,
                );
                Ok(observation)
            }
            Err(error) => {
                let _ = self.interventions.finish(intervention_read, false);
                Err(error)
            }
        }
    }
}
