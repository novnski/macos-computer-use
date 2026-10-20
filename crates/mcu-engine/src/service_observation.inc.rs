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
    ) -> ActionResult {
        self.action_successor_for(
            &stored.app,
            stored.options.limit,
            stored.options.max_depth,
            Some(&stored.elements),
            Duration::ZERO,
            result,
        )
    }

    fn settled_action_successor(
        &self,
        stored: &StoredObservation,
        result: ActionResult,
    ) -> ActionResult {
        self.action_successor_for(
            &stored.app,
            stored.options.limit,
            stored.options.max_depth,
            Some(&stored.elements),
            Duration::from_millis(1_300),
            result,
        )
    }

    fn action_successor_for(
        &self,
        app: &RunningApplication,
        limit: usize,
        max_depth: usize,
        before: Option<&[ObservedElement]>,
        settle_cap: Duration,
        mut result: ActionResult,
    ) -> ActionResult {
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
            reads = reads.saturating_add(1);
            match native::observe(
                &next_options,
                Uuid::new_v4().to_string(),
                ttl,
                None,
            ) {
                Ok(observation) => {
                    let changed = before
                        .is_some_and(|before| successor_settle_changed(before, &observation.elements));
                    selected = Some(observation);
                    if changed || settle_cap.is_zero() || Instant::now() >= deadline {
                        break;
                    }
                }
                Err(error) => {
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
            std::thread::sleep(quiet.min(remaining));
        }
        if let Some(mut observation) = selected {
            observation.intervention = self.interventions.finish(intervention_read, true);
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
            self.observation_store().insert(
                observation.observation_id.clone(),
                &observation,
                next_options,
            );
        } else {
            let _ = self.interventions.finish(intervention_read, false);
            // The action already returned success. A failed paired read cannot turn it into a
            // replayable error or claim that its effect is known.
            result.post_read_error = post_read_error;
        }
        result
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
