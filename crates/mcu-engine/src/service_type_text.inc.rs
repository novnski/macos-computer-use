impl LocalEngine {
    fn bounded_type_text_prepare(
        &self,
        stored: &StoredObservation,
        options: &TypeTextOptions,
        control: &RequestControl,
    ) -> Result<native::SendPreparedTypeText, EngineError> {
        control.check_before_dispatch()?;
        self.interventions.validate(&stored.intervention)?;
        let Some(permit) = SuccessorReadPermit::acquire() else {
            return Err(EngineError::ActionPreparation(
                "typed-text preflight readers are busy".to_string(),
            ));
        };
        let state = stored.clone();
        let request = options.clone();
        let direct_foreground = foreground_auto_direct();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-prepare-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                let result = native::with_direct_foreground_prepare(direct_foreground, || {
                    objc2::rc::autoreleasepool(|_| native::prepare_type_text(&state, &request))
                });
                let _ = sender.send(result);
            });
        if spawned.is_err() {
            return Err(EngineError::ActionPreparation(
                "typed-text preflight worker could not start".to_string(),
            ));
        }
        loop {
            control.check_before_dispatch()?;
            self.require_operator(control, &stored.app)?;
            self.interventions.validate(&stored.intervention)?;
            let remaining = control.remaining().unwrap_or(Duration::ZERO);
            if remaining.is_zero() {
                return Err(EngineError::TimeoutBeforeDispatch);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    control.check_before_dispatch()?;
                    self.require_operator(control, &stored.app)?;
                    self.interventions.validate(&stored.intervention)?;
                    return result;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(EngineError::ActionPreparation(
                        "typed-text preflight worker ended without a result".to_string(),
                    ));
                }
            }
        }
    }

    pub fn type_text(
        &self,
        options: TypeTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::TypeText(options), trace)? {
            EngineResponse::TypeText(result) => Ok(result),
            _ => unreachable!("type-text request returned the wrong response"),
        }
    }

    fn observed_type_text(
        &self,
        options: &TypeTextOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        // A 20-second cooperative deadline limits checkpoints and passive AX worker waits;
        // a shorter caller deadline wins. Foreground activation/restoration are inherited
        // synchronous mutating calls and cannot be detached without risking late activation.
        let whole_deadline = Instant::now() + Duration::from_secs(20);
        let mut bounded = control.clone();
        bounded.deadline = Some(control.deadline.map_or(whole_deadline, |deadline| {
            deadline.min(whole_deadline)
        }));
        bounded.check_before_dispatch()?;
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.type_text_with_stored(stored,options,&bounded)
    }

    fn type_text_with_stored(&self,stored:StoredObservation,options:&TypeTextOptions,control:&RequestControl)->Result<ActionResult,EngineError>{
        let mut bounded=control.clone();
        let own_deadline=Instant::now()+Duration::from_secs(20);
        bounded.deadline=Some(control.deadline.map_or(own_deadline,|deadline|deadline.min(own_deadline)));
        bounded.check_before_dispatch()?;
        self.require_operator(&bounded, &stored.app)?;
        let _focus = self.focus_guard.begin(bounded.session_id(), &stored.app);
        let prepared = self.bounded_type_text_prepare(&stored, options, &bounded)?;
        let direct_keys = foreground_auto_direct() && native::prepared_type_text_uses_keys(&prepared);
        bounded.check_before_dispatch()?;
        if direct_keys {
            self.foreground_policy.authorize("typed keys in frontmost app")?;
        }
        self.interventions.validate(&stored.intervention)?;
        let lease = match options.delivery {
            KeyDelivery::Background => None,
            KeyDelivery::ForegroundLease => Some(foreground::ForegroundLease::begin(
                self.foreground_policy.clone(),
                self.focus_guard.clone(),
                &stored.app,
                bounded.remaining().unwrap_or(Duration::ZERO),
                "foreground typed text",
            )?),
        };
        bounded.check_before_dispatch()?;
        let (suspension, substitution_report) = if options.disable_substitutions {
            let (owner, report) = substitutions::SubstitutionSuspension::begin(&stored.app, || {
                bounded.check_before_dispatch()?;
                self.require_operator(&bounded, &stored.app)?;
                self.interventions.validate(&stored.intervention)?;
                if direct_keys {
                    self.foreground_policy.authorize("typed keys in frontmost app")?;
                }
                if let Some(lease) = lease.as_ref() {
                    lease.checkpoint().map_err(|_| EngineError::ForegroundActivationFailed)?;
                }
                Ok(())
            })?;
            (owner, Some(report))
        } else {
            (None, None)
        };
        let executed = native::execute_type_text(
            &stored,
            options,
            prepared,
            || {
                bounded.check_before_dispatch()?;
                self.require_operator(&bounded, &stored.app)?;
                self.interventions.validate(&stored.intervention)?;
                if direct_keys {
                    self.foreground_policy.authorize("typed keys in frontmost app")?;
                }
                if let Some(lease) = lease.as_ref() {
                    lease.checkpoint().map_err(|_| EngineError::ForegroundActivationFailed)?;
                }
                Ok(())
            },
            || self.consume_observation(&stored, &options.observation_id, &bounded),
            || {
                self.successor_checkpoint(&bounded, &stored.app, &stored.intervention, lease.as_ref())?;
                if direct_keys {
                    self.foreground_policy.authorize("typed keys in frontmost app")?;
                }
                Ok(())
            },
        );
        // Finish on every ordinary exit, including an AX/foreground/intervention error. The
        // separate owner covers abrupt engine or server death through pipe EOF and its journal.
        let substitution_report = suspension.map_or(substitution_report, |owner| Some(owner.finish()));
        let restoration_confirmed = substitution_report.as_ref().is_none_or(substitutions::SubstitutionReport::restoration_confirmed);
        let mut result = match executed {
            Ok(result) => result,
            Err(error) => return Err(if restoration_confirmed { error } else { EngineError::SubstitutionRestoreUnconfirmed }),
        };
        result.substitutions = substitution_report;
        if !restoration_confirmed {
            if let Some(typing) = result.typing.as_mut() {
                typing.verified = false;
                typing.verification = TypingVerification::Unconfirmed;
            }
            result.post_read_error = Some("substitution_restore_unconfirmed".to_owned());
            result.requires_observation = true;
        }
        if let Some(lease) = lease {
            // Restore before returning anything resembling observation authority. A successor
            // captured while the target was frontmost would describe the wrong user state.
            let report = lease.finish();
            let mut result = result;
            result.app.active = focus::frontmost_pid() == Some(stored.app.pid);
            let restoration_ok = report.restored && report.key_window_restored != Some(false);
            result.foreground_lease = Some(report);
            result.requires_observation = true;
            result.observation_id = None;
            result.expires_in_ms = None;
            result.elements = None;
            result.truncated = None;
            result.effect = None;
            // The restoration call is synchronous. Input cancellation, Stop, intervention or
            // target exit during it takes precedence over a typed-text result, including a
            // restoration-failure result; none of those outcomes is replayable.
            if native::process_terminated(stored.app.pid) {
                return Err(EngineError::AppTerminatedDuringInput);
            }
            self.successor_checkpoint(&bounded, &stored.app, &stored.intervention, None)?;
            if native::process_terminated(stored.app.pid) {
                return Err(EngineError::AppTerminatedDuringInput);
            }
            if !restoration_ok {
                if let Some(typing) = result.typing.as_mut() {
                    typing.verified = false;
                    typing.verification = TypingVerification::Unconfirmed;
                }
                result.post_read_error = Some("foreground_restore_unconfirmed".to_string());
                return Ok(result);
            }
            // The exact edit may be verified, but callers must observe after focus restoration.
            return Ok(result);
        }
        if result.typing.as_ref().is_some_and(|typing| typing.verified) {
            self.settled_action_successor(&stored, result, &bounded, None)
        } else {
            self.successor_checkpoint(&bounded, &stored.app, &stored.intervention, None)?;
            Ok(result)
        }
    }
}
