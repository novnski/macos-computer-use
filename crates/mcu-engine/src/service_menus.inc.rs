impl LocalEngine {
    fn menu_checkpoint(
        &self,
        app: &RunningApplication,
        control: &RequestControl,
        intervention: &InterventionStatus,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.require_operator(control, app)?;
        self.interventions.validate(intervention)
    }

    fn menu_deadline(&self, control: &RequestControl) -> Instant {
        let deadline = Instant::now() + Duration::from_secs(2);
        control
            .deadline
            .map_or(deadline, |request| request.min(deadline))
    }

    fn bounded_menu_read<T: Send + 'static>(
        &self,
        app: &RunningApplication,
        control: &RequestControl,
        intervention: &InterventionStatus,
        deadline: Instant,
        read: impl FnOnce() -> Result<T, EngineError> + Send + 'static,
    ) -> Result<T, EngineError> {
        self.menu_checkpoint(app, control, intervention)?;
        let Some(permit) = SuccessorReadPermit::acquire() else {
            return Err(EngineError::MenuSearchIncomplete);
        };
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-menu-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                // No engine/store/operator/dispatch authority crosses this boundary. Dropping
                // the receiver permanently retires this read, including its retained AX plan.
                let result = objc2::rc::autoreleasepool(|_| read());
                let _ = sender.send(result);
            });
        if spawned.is_err() {
            return Err(EngineError::MenuSearchIncomplete);
        }
        loop {
            self.menu_checkpoint(app, control, intervention)?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(EngineError::MenuSearchIncomplete);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    self.menu_checkpoint(app, control, intervention)?;
                    if Instant::now() >= deadline {
                        return Err(EngineError::MenuSearchIncomplete);
                    }
                    return result;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(EngineError::MenuSearchIncomplete);
                }
            }
        }
    }

    fn menu_list_request(
        &self,
        options: MenuListOptions,
        control: &RequestControl,
    ) -> Result<MenuListing, EngineError> {
        if !(1..=6).contains(&options.depth) || !(1..=2_000).contains(&options.limit) {
            return Err(EngineError::InvalidInput(
                "menu depth must be 1..6 and limit must be 1..2000".to_string(),
            ));
        }
        if options
            .menu
            .as_ref()
            .is_some_and(|menu| menu.is_empty() || menu.chars().count() > 300)
        {
            return Err(EngineError::InvalidInput(
                "menu must be 1..300 characters".to_string(),
            ));
        }
        self.operator.require_allowed(control.session_id(), None)?;
        let app = native::resolve_target(&options.target)?;
        self.require_operator(control, &app)?;
        let intervention = self
            .interventions
            .finish(self.interventions.begin(app.pid), true);
        let deadline = self.menu_deadline(control);
        let worker_app = app.clone();
        let worker_control = control.clone();
        let listing =
            self.bounded_menu_read(&app, control, &intervention, deadline, move || {
                native::list_app_menu(&worker_app, &options, deadline, || {
                    worker_control.check_before_dispatch()
                })
            })?;
        self.menu_checkpoint(&app, control, &intervention)?;
        Ok(listing)
    }

    fn menu_invoke_request(
        &self,
        options: MenuInvokeOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        self.menu_invoke_with_observation(options, None, control)
    }
    fn observation_menu(
        &self,
        observation_id: String,
        path: Vec<String>,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = self.observation_store().get(&observation_id)?;
        if stored.owner_session != control.session_id() {
            return Err(EngineError::StaleObservation);
        }
        self.menu_invoke_with_observation(
            MenuInvokeOptions {
                target: AppTarget::Pid {
                    pid: stored.app.pid,
                },
                path,
            },
            Some((observation_id, stored)),
            control,
        )
    }
    fn menu_invoke_with_observation(
        &self,
        options: MenuInvokeOptions,
        observed: Option<(String, StoredObservation)>,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        if options.path.is_empty()
            || options.path.len() > 8
            || options
                .path
                .iter()
                .any(|part| part.is_empty() || part.chars().count() > 300)
        {
            return Err(EngineError::InvalidInput(
                "path must have 1..8 nonempty titles of at most 300 characters".to_string(),
            ));
        }
        self.operator.require_allowed(control.session_id(), None)?;
        let app = native::resolve_target(&options.target)?;
        self.require_operator(control, &app)?;
        if let Some((_, stored)) = &observed {
            self.structured.require_explicit_observation(control.session_id(), app.pid, stored.freshness_generation)?;
        } else {
            self.structured.require_fresh_observation(control.session_id(), app.pid)?;
        }
        let intervention = self
            .interventions
            .finish(self.interventions.begin(app.pid), true);
        let deadline = self.menu_deadline(control);
        let worker_app = app.clone();
        let worker_control = control.clone();
        let prepared =
            self.bounded_menu_read(&app, control, &intervention, deadline, move || {
                native::prepare_menu_command(&worker_app, &options.path, deadline, || {
                    worker_control.check_before_dispatch()
                })
            })?;
        let deadline = self.menu_deadline(control);
        let worker_control = control.clone();
        let prepared =
            self.bounded_menu_read(&app, control, &intervention, deadline, move || {
                native::revalidate_menu_command(prepared, deadline, || {
                    worker_control.check_before_dispatch()
                })
            })?;
        let _focus = self.focus_guard.begin(control.session_id(), &app);
        let mut result = native::press_prepared_menu_command(prepared, || {
            self.menu_checkpoint(&app, control, &intervention)?;
            if let Some((id, stored)) = &observed {
                self.consume_observation(stored, id, control)?;
            }
            if observed.is_none() {
                self.structured.require_fresh_observation(control.session_id(), app.pid)?;
            }
            if Instant::now() >= deadline {
                return Err(EngineError::MenuSearchIncomplete);
            }
            Ok(())
        })?;
        control.check_after_dispatch()?;
        result.intervention = Some(intervention.clone());
        if let Some((_, stored)) = observed {
            return self.action_successor(&stored, result, control, None);
        }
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
}
