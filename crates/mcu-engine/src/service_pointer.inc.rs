use std::cell::RefCell;

impl LocalEngine {
    fn observed_click(
        &self,
        options: ClickOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.click_with_stored(stored, options, control)
    }

    fn click_with_stored(
        &self,
        stored: StoredObservation,
        options: ClickOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        self.require_operator(control, &stored.app)?;
        let foreground_delivery = matches!(options.delivery, KeyDelivery::ForegroundLease);
        if foreground_delivery {
            self.foreground_policy
                .refuse_never("foreground pointer lease")?;
        }
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let previous_pointer = foreground_delivery
            .then(native::hardware_pointer_location)
            .transpose()?;
        let lease = RefCell::new(None);
        let result = native::click(
            &stored,
            &options,
            previous_pointer,
            |point| {
                self.interventions
                    .expect_pointer(stored.app.pid, point.x, point.y)
            },
            || {
                if foreground_delivery {
                    *lease.borrow_mut() = Some(foreground::ForegroundLease::begin(
                        self.foreground_policy.clone(),
                        self.focus_guard.clone(),
                        &stored.app,
                        Duration::from_millis(options.duration_ms),
                        "foreground pointer lease",
                    )?);
                }
                self.consume_observation(&stored, &options.observation_id, control)
            },
            || {
                let active_lease = lease.borrow();
                self.pointer_checkpoint(
                    control,
                    &stored.app,
                    &stored.intervention,
                    active_lease.as_ref(),
                )
            },
        )
        .map_err(|error| native::pointer_refusal_diagnostic(error, &stored, &options.element_id))?;
        let mut result = {
            let active_lease = lease.borrow();
            self.settled_action_successor(&stored, result, control, active_lease.as_ref())?
        };
        if let Some(lease) = lease.into_inner() {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }

    fn observed_move_pointer(
        &self,
        options: MovePointerOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.move_pointer_with_stored(stored, options, control)
    }

    fn move_pointer_with_stored(
        &self,
        stored: StoredObservation,
        options: MovePointerOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        self.require_operator(control, &stored.app)?;
        let foreground_delivery = matches!(options.delivery, KeyDelivery::ForegroundLease);
        if foreground_delivery {
            self.foreground_policy
                .refuse_never("foreground pointer lease")?;
        }
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let previous_pointer = foreground_delivery
            .then(native::hardware_pointer_location)
            .transpose()?;
        let lease = RefCell::new(None);
        let result = native::move_pointer(
            &stored,
            &options,
            previous_pointer,
            |point| {
                self.interventions
                    .expect_pointer(stored.app.pid, point.x, point.y)
            },
            || {
                if foreground_delivery {
                    *lease.borrow_mut() = Some(foreground::ForegroundLease::begin(
                        self.foreground_policy.clone(),
                        self.focus_guard.clone(),
                        &stored.app,
                        Duration::from_millis(options.duration_ms),
                        "foreground pointer lease",
                    )?);
                }
                self.consume_observation(&stored, &options.observation_id, control)
            },
            || {
                let active_lease = lease.borrow();
                self.pointer_checkpoint(
                    control,
                    &stored.app,
                    &stored.intervention,
                    active_lease.as_ref(),
                )
            },
        )
        .map_err(|error| native::pointer_refusal_diagnostic(error, &stored, &options.element_id))?;
        let mut result = {
            let active_lease = lease.borrow();
            self.action_successor(&stored, result, control, active_lease.as_ref())?
        };
        if let Some(lease) = lease.into_inner() {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }

    fn observed_scroll(
        &self,
        options: ScrollOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.scroll_with_stored(stored, options, control)
    }

    fn scroll_with_stored(
        &self,
        stored: StoredObservation,
        options: ScrollOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        self.require_operator(control, &stored.app)?;
        let foreground_delivery = matches!(options.delivery, KeyDelivery::ForegroundLease);
        if foreground_delivery {
            self.foreground_policy
                .refuse_never("foreground scroll lease")?;
        }
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let previous_pointer = foreground_delivery
            .then(native::hardware_pointer_location)
            .transpose()?;
        let lease = RefCell::new(None);
        let result = native::scroll(
            &stored,
            &options,
            previous_pointer,
            |point| {
                self.interventions
                    .expect_pointer(stored.app.pid, point.x, point.y)
            },
            || {
                if foreground_delivery {
                    *lease.borrow_mut() = Some(foreground::ForegroundLease::begin(
                        self.foreground_policy.clone(),
                        self.focus_guard.clone(),
                        &stored.app,
                        Duration::from_millis(1_500),
                        "foreground scroll lease",
                    )?);
                }
                self.consume_observation(&stored, &options.observation_id, control)
            },
            || {
                let active_lease = lease.borrow();
                self.pointer_checkpoint(
                    control,
                    &stored.app,
                    &stored.intervention,
                    active_lease.as_ref(),
                )
            },
        )?;
        let mut result = {
            let active_lease = lease.borrow();
            self.settled_action_successor(&stored, result, control, active_lease.as_ref())?
        };
        if let Some(lease) = lease.into_inner() {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }

    fn observed_drag(
        &self,
        options: DragOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.drag_with_stored(stored, options, control)
    }

    fn drag_with_stored(
        &self,
        stored: StoredObservation,
        options: DragOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        stored.require_coordinate_authority()?;
        self.require_operator(control, &stored.app)?;
        let foreground_delivery = matches!(options.delivery, KeyDelivery::ForegroundLease);
        if foreground_delivery {
            self.foreground_policy
                .refuse_never("foreground drag lease")?;
        }
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let previous_pointer = foreground_delivery
            .then(native::hardware_pointer_location)
            .transpose()?;
        let lease = RefCell::new(None);
        let result = native::drag(
            &stored,
            &options,
            previous_pointer,
            |point| {
                self.interventions
                    .expect_pointer(stored.app.pid, point.x, point.y)
            },
            || {
                if foreground_delivery {
                    *lease.borrow_mut() = Some(foreground::ForegroundLease::begin(
                        self.foreground_policy.clone(),
                        self.focus_guard.clone(),
                        &stored.app,
                        Duration::from_secs(30),
                        "foreground drag lease",
                    )?);
                }
                self.consume_observation(&stored, &options.observation_id, control)
            },
            || {
                let active_lease = lease.borrow();
                self.pointer_checkpoint(
                    control,
                    &stored.app,
                    &stored.intervention,
                    active_lease.as_ref(),
                )
            },
        )
        .map_err(|error| {
            // A drag targets the observed window containing its path. Verified private VM only:
            // name the refusal's first gate, as click/move/scroll already do.
            let window = stored
                .elements
                .iter()
                .find(|row| row.role.as_deref() == Some("AXWindow"))
                .map(|row| row.id.clone())
                .unwrap_or_default();
            native::pointer_refusal_diagnostic(error, &stored, &window)
        })?;
        let mut result = {
            let active_lease = lease.borrow();
            self.settled_action_successor(&stored, result, control, active_lease.as_ref())?
        };
        if let Some(lease) = lease.into_inner() {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }

    fn pointer_checkpoint(
        &self,
        control: &RequestControl,
        app: &RunningApplication,
        intervention: &InterventionStatus,
        lease: Option<&foreground::ForegroundLease>,
    ) -> Result<(), EngineError> {
        control.check_after_dispatch()?;
        if let Some(lease) = lease {
            self.require_operator(control, app).map_err(|error| {
                EngineError::ForegroundLeaseInterrupted(error.code().to_string())
            })?;
            lease.checkpoint().map_err(|error| {
                EngineError::ForegroundLeaseInterrupted(error.code().to_string())
            })?;
        } else {
            self.require_operator(control, app)
                .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().to_string()))?;
        }
        self.interventions.validate(intervention)
    }
}
