include!("service_capture_only_successor.inc.rs");
include!("service_capture_guard.inc.rs");
include!("service_observation_refresh.inc.rs");
include!("service_observation_timing.inc.rs");
include!("service_observation_consume.inc.rs");
struct SuccessorRead<'a> {
    authority_source: Option<&'a StoredObservation>,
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
            .require_allowed(control.session_id(), key.as_deref())?;
        #[cfg(target_os="macos")] native::policy_guard_app(app)?;
        Ok(())
    }

    fn target_checkpoint(
        &self,
        control: &RequestControl,
        app: &RunningApplication,
        intervention: &InterventionStatus,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.require_operator(control, app)?;
        self.interventions.validate(intervention)
    }

    fn action_successor(
        &self,
        stored: &StoredObservation,
        result: ActionResult,
        control: &RequestControl,
        lease: Option<&foreground::ForegroundLease>,
    ) -> Result<ActionResult, EngineError> {
        if stored.authority_kind == ObservationAuthorityKind::Capture {
            return Ok(self.capture_only_successor(stored, result, control, lease));
        }
        self.action_successor_for(
            &stored.app,
            stored.options.limit,
            stored.options.max_depth,
            result,
            SuccessorRead {
                authority_source: Some(stored),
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
        if stored.authority_kind == ObservationAuthorityKind::Capture {
            return Ok(self.capture_only_successor(stored, result, control, lease));
        }
        self.action_successor_for(
            &stored.app,
            stored.options.limit,
            stored.options.max_depth,
            result,
            SuccessorRead {
                authority_source: Some(stored),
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
            authority_source,
            before,
            settle_cap,
            control,
            intervention,
            lease,
        } = read;
        if let Some(source) = authority_source { result.authority_mode = source.authority_mode; }
        let freshness_generation = self.structured.generation();
        let settle_cap = action_contract::settle_cap(settle_cap);
        let mut next_options = ObserveOptions::bounded(
            AppTarget::Pid { pid: app.pid },
            if action_contract::full_effect() {
                1_200
            } else {
                limit
            },
            if action_contract::full_effect() {
                30
            } else {
                max_depth
            },
        );
        if before.is_some() {
            // An observation-backed action already requested renderer accessibility. Keep its
            // bounded successor read passive if it outlives the caller.
            next_options = next_options.passive_only();
        }
        // Observation-free app-menu shortcuts may be the first Chrome interaction; retain the
        // established one-time, idempotent renderer accessibility publication for that path.
        let ttl = { self.observation_store().ttl };
        let intervention_read = self.interventions.begin(app.pid);
        let started = Instant::now();
        // This is the one deadline for the whole paired read, including immediate successors.
        // A zero settle cap changes polling only; it never restores the native 15 s budget.
        let settle_deadline = started + settle_cap.max(Duration::from_millis(1_300));
        let deadline = control
            .deadline
            .map_or(settle_deadline, |request_deadline| {
                settle_deadline.min(request_deadline)
            });
        let mut post_read_error = None;
        let mut settled = false;
        let mut complete_reads = 0_u8;
        let mut structural_retry_used = false;
        let mut last_complete: Option<Observation> = None;
        let mut candidate_active = false;
        let mut timing = SuccessorReadTiming::default();
        let prior = Arc::new(before.unwrap_or(&[]).to_vec());
        let wait = SuccessorWait {
            control,
            app,
            intervention,
            lease,
        };
        let selected = loop {
            self.successor_checkpoint(control, app, intervention, lease)?;
            let read_started = Instant::now();
            let native_read =
                match self.bounded_successor_read(&next_options, ttl, deadline, &prior, &wait)? {
                    PassiveSuccessorRead::Completed(result) => *result,
                    PassiveSuccessorRead::Deadline => {
                        self.successor_checkpoint(control, app, intervention, lease)?;
                        post_read_error = Some("successor_read_deadline".to_string());
                        break None;
                    }
                    PassiveSuccessorRead::Unavailable => {
                        self.successor_checkpoint(control, app, intervention, lease)?;
                        post_read_error = Some("successor_read_unavailable".to_string());
                        break None;
                    }
                };
            timing.note_read(read_started.elapsed());
            match native_read {
                Ok((mut observation, structurally_complete)) => {
                    self.successor_checkpoint(control, app, intervention, lease)?;
                    let deadline_exceeded = Instant::now() >= deadline;
                    if observation.truncated_by_time
                        || observation.app_unresponsive.is_some()
                        || deadline_exceeded
                    {
                        post_read_error = Some("successor_read_timeout".to_string());
                        break None;
                    }
                    if !structurally_complete {
                        // A fast structural miss can be transient while the UI publishes a
                        // delayed update. Retry it once only, with room for a useful AX read.
                        let retry_quiet = Duration::from_millis(75);
                        let read_headroom = Duration::from_millis(250);
                        if !structural_retry_used
                            && deadline.saturating_duration_since(Instant::now())
                                > retry_quiet + read_headroom
                        {
                            structural_retry_used = true;
                            self.successor_quiet_wait(
                                retry_quiet,
                                control,
                                app,
                                intervention,
                                lease,
                            )?;
                            continue;
                        }
                        post_read_error = Some("successor_read_incomplete".to_string());
                        break None;
                    }
                    if let Some(source) = authority_source
                        && let Err(error) = source.inherit_observation_scope(&mut observation)
                    {
                        post_read_error = Some(error.code().to_string());
                        break None;
                    }
                    complete_reads = complete_reads.saturating_add(1);
                    let net_changed = before.is_some_and(|before| {
                        successor_settle_changed(before, &observation.elements)
                    });
                    if settle_cap.is_zero() {
                        settled = true;
                        break Some(observation);
                    }
                    // A single changed read may be unrelated pending UI work. The next complete
                    // read must be quiet relative to that candidate and still changed from the
                    // pre-action observation before it can grant successor authority.
                    if candidate_active
                        && net_changed
                        && last_complete.as_ref().is_some_and(|candidate| {
                            !successor_settle_changed(&candidate.elements, &observation.elements)
                        })
                    {
                        settled = true;
                        break Some(observation);
                    }
                    candidate_active = net_changed;
                    last_complete = Some(observation);
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    // Preserve the last complete read when there is too little time for another
                    // useful AX traversal. Waiting still checks interruption.
                    let read_headroom = Duration::from_millis(250);
                    let quiet = if complete_reads == 1 && !net_changed {
                        Duration::from_millis(650)
                    } else {
                        Duration::from_millis(75)
                    };
                    if remaining <= quiet + read_headroom
                        && !timing.take_confirmation(candidate_active, remaining, quiet)
                    {
                        self.successor_quiet_wait(remaining, control, app, intervention, lease)?;
                        break last_complete.take();
                    }
                    let quiet_started = Instant::now();
                    self.successor_quiet_wait(quiet, control, app, intervention, lease)?;
                    timing.note_quiet(quiet, quiet_started.elapsed());
                }
                Err(error) => {
                    self.successor_checkpoint(control, app, intervention, lease)?;
                    post_read_error = Some(error.code().to_string());
                    break None;
                }
            }
        };
        // A confirmation that could not finish adds nothing: this is the same healthy cap.
        let selected = if selected.is_none() && timing.confirm_read {
            post_read_error = None;
            last_complete
        } else {
            selected
        };
        timing.emit(&self.telemetry, settled, candidate_active, started);
        if let Some(mut observation) = selected {
            observation.intervention = self.interventions.finish(intervention_read, true);
            self.successor_checkpoint(control, app, intervention, lease)?;
            if observation.intervention.requires_requery {
                return Err(EngineError::SuccessorInterrupted(
                    "user_intervention_requires_observation".to_string(),
                ));
            }
            self.successor_checkpoint(control, app, &observation.intervention, lease)?;
            let settle_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
            if let Some(before) = before {
                result.effect = Some(classify_effect(
                    before,
                    &observation.elements,
                    settle_ms,
                    settled,
                ));
            }
            // An unconfirmed adaptive read at cap is diagnostic only. It grants no new action.
            if !settled {
                result.requires_observation = true;
                result.intervention = Some(observation.intervention.clone());
                self.successor_checkpoint(control, app, &observation.intervention, lease)?;
                return Ok(result);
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
                control.session_id(),
                freshness_generation,
            );
            if let Err(error) =
                self.successor_checkpoint(control, app, &observation.intervention, lease)
            {
                self.observation_store().retire(&observation.observation_id);
                return Err(error);
            }
        } else {
            // A failed AX read with no external input still has a valid monitor generation.
            // Acknowledging that generation does not authorize the incomplete observation.
            let final_intervention = self.interventions.finish(intervention_read, true);
            self.successor_checkpoint(control, app, intervention, lease)?;
            if final_intervention.requires_requery {
                return Err(EngineError::SuccessorInterrupted(
                    "user_intervention_requires_observation".to_string(),
                ));
            }
            // The action already returned success. A failed paired read cannot turn it into a
            // replayable error or claim that its effect is known.
            result.requires_observation = true;
            result.effect = None;
            result.post_read_error = post_read_error;
            result.intervention = Some(final_intervention.clone());
            self.successor_checkpoint(control, app, &final_intervention, lease)?;
        }
        Ok(result)
    }

    fn guarded_observe(
        &self,
        options: ObserveOptions,
        control: &RequestControl,
    ) -> Result<Observation, EngineError> {
        self.guarded_observe_at_generation(options, control, None, None)
    }

    fn guarded_observe_at_generation(
        &self,
        options: ObserveOptions,
        control: &RequestControl,
        prior_generation: Option<u64>,
        source: Option<RefreshSource>,
    ) -> Result<Observation, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        let observation_id = Uuid::new_v4().to_string();
        let ttl = { self.observation_store().ttl };
        let resolved = native::resolve_target(&options.target)?;
        self.require_operator(control, &resolved)?;
        self.focus_guard.note_read_target(control.session_id(),&resolved);
        native::warm_input_policy(&resolved,control)?;
        let include_blockers = options.include_blockers;
        let include_menu_bar=options.include_menu_bar;let window_id=options.window_id;
        let request_web_accessibility=options.request_web_accessibility;
        let options = ObserveOptions::bounded(
            AppTarget::Pid { pid: resolved.pid },
            options.limit,
            options.max_depth,
        )
        .with_blockers(include_blockers);
        let mut options=if request_web_accessibility{options}else{options.passive_only()};
        options.include_menu_bar=include_menu_bar;options.window_id=window_id;
        let intervention_read = self.interventions.begin(resolved.pid);
        let structured_generation = prior_generation.unwrap_or_else(|| self.structured.generation());
        match native::observe(&options, observation_id, ttl, Some(control)) {
            Ok(mut observation) => {
                observation.intervention = self.interventions.finish(intervention_read, true);
                self.attach_distractions(control, &mut observation);
                if let Some(source) = &source {
                    self.check_refresh_source(source, control)?;
                    source.expected.inherit_observation_scope(&mut observation)?;
                }
                let mut store = self.observation_store();
                if let Some(source) = &source {
                    self.check_refresh_source_locked(source, &mut store, control)?;
                }
                store.insert(
                    observation.observation_id.clone(),
                    &observation,
                    options,
                    control.session_id(),
                    structured_generation,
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
