impl LocalEngine {
    fn press_key_request(
        &self,
        options: PressKeyOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        match (options.observation_id.as_deref(), options.target.as_ref()) {
            (Some(observation_id), None) => self.observed_press_key(
                observation_id,
                &options.key,
                options.duration_ms,
                options.delivery,
                control,
            ),
            (None, Some(target)) => {
                if options.duration_ms != 0 {
                    return Err(EngineError::InvalidInput(
                        "duration_ms applies only with observation_id".to_string(),
                    ));
                }
                if matches!(options.delivery, KeyDelivery::ForegroundLease) {
                    return Err(EngineError::InvalidInput(
                        "foreground applies only with observation_id".to_string(),
                    ));
                }
                self.app_menu_press_key(target, &options.key, control)
            }
            _ => Err(EngineError::InvalidInput(
                "pass exactly one of observation_id or app".to_string(),
            )),
        }
    }

    fn app_menu_press_key(
        &self,
        target: &AppTarget,
        key: &str,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        let app = native::resolve_target(target)?;
        self.require_operator(control, &app)?;
        self.structured
            .require_fresh_observation(control.session_id(), app.pid)?;
        let intervention_read = self.interventions.begin(app.pid);
        let prepared = match native::prepare_menu_key(&app, key, || {
            control.check_before_dispatch()?;
            self.structured
                .require_fresh_observation(control.session_id(), app.pid)?;
            self.require_operator(control, &app)
        }) {
            Ok(prepared) => prepared,
            Err(error) => {
                let _ = self.interventions.finish(intervention_read, false);
                return Err(error);
            }
        };
        let intervention = self.interventions.finish(intervention_read, true);
        let _focus = self.focus_guard.begin(control.session_id(), &app);
        let mut result = native::press_prepared_menu_key(prepared, || {
            control.check_before_dispatch()?;
            self.structured
                .require_fresh_observation(control.session_id(), app.pid)?;
            self.require_operator(control, &app)?;
            self.interventions.validate(&intervention)
        })?;
        control.check_after_dispatch()?;
        result.intervention = Some(intervention.clone());
        self.action_successor_for(
            &app,
            80,
            10,
            result,
            SuccessorRead {
                authority_source: None,
                before: None,
                settle_cap: Duration::ZERO,
                control,
                intervention: &intervention,
                lease: None,
            },
        )
    }

    fn observed_press_key(
        &self,
        observation_id: &str,
        key: &str,
        duration_ms: u64,
        delivery: KeyDelivery,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        let direct = foreground_auto_direct() && matches!(delivery, KeyDelivery::Background);
        self.press_key_with_stored(
            stored,
            observation_id,
            key,
            duration_ms,
            if direct { KeyDelivery::ForegroundLease } else { delivery },
            !direct,
            None,
            control,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn press_key_with_stored(
        &self,
        stored: StoredObservation,
        observation_id: &str,
        key: &str,
        duration_ms: u64,
        delivery: KeyDelivery,
        acquire_lease: bool,
        expected: Option<&str>,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let direct = matches!(delivery, KeyDelivery::ForegroundLease) && !acquire_lease;
        if direct {
            self.foreground_policy.authorize("keys in frontmost app")?;
            if app_activation::frontmost_pid() != Some(stored.app.pid) {
                return Err(EngineError::ForegroundChanged);
            }
        }
        self.require_operator(control, &stored.app)?;
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let lease = match delivery {
            KeyDelivery::Background => None,
            KeyDelivery::ForegroundLease if acquire_lease => {
                Some(foreground::ForegroundLease::begin(
                    self.foreground_policy.clone(),
                    self.focus_guard.clone(),
                    &stored.app,
                    Duration::from_millis(duration_ms),
                    "foreground key lease",
                )?)
            }
            KeyDelivery::ForegroundLease => None,
        };
        let result = native::press_key_for_target(
            &stored,
            key,
            duration_ms,
            delivery,
            expected,
            || self.consume_observation(&stored, observation_id, control),
            || {
                if direct {
                    control.check_after_dispatch()?;
                    self.foreground_policy
                        .authorize("keys in frontmost app")
                        .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().to_string()))?;
                    if app_activation::frontmost_pid() != Some(stored.app.pid) {
                        return Err(EngineError::ForegroundChanged);
                    }
                }
                self.pointer_checkpoint(
                    control,
                    &stored.app,
                    &stored.intervention,
                    lease.as_ref(),
                )
            },
        )?;
        let mut result = self.settled_action_successor(&stored, result, control, lease.as_ref())?;
        if let Some(lease) = lease {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }
}
