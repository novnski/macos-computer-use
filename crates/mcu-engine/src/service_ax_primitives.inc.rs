impl LocalEngine {
    fn ax_primitive_checkpoint(
        &self,
        stored: &StoredObservation,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.require_operator(control, &stored.app)?;
        if stored.owner_session != control.session_id() {
            return Err(EngineError::StaleObservation);
        }
        self.structured
            .require_explicit_observation(control.session_id(), stored.app.pid, stored.freshness_generation)?;
        self.interventions.validate(&stored.intervention)?;
        let live = native::resolve_target(&AppTarget::Pid {
            pid: stored.app.pid,
        })?;
        if live.bundle_id != stored.app.bundle_id || live.name != stored.app.name {
            return Err(EngineError::ElementChanged);
        }
        Ok(())
    }
    fn secondary_action_request(
        &self,
        options: SecondaryActionOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = self.observation_store().get(&options.observation_id)?;
        self.require_operator(control, &stored.app)?;
        let opens_dock = options.action == "AXPress"
            && stored
                .elements
                .iter()
                .find(|row| row.id == options.element_id)
                .is_some_and(|row| row.role.as_deref() == Some("AXDockItem"));
        if options.action == "AXRaise" || opens_dock {
            self.foreground_policy.authorize("secondary_action_raise")?;
        }
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let result = native::secondary_action(&stored, &options, || {
            self.ax_primitive_checkpoint(&stored, control)?;
            self.consume_observation(&stored, &options.observation_id, control)
        })?;
        self.settled_action_successor(&stored, result, control, None)
    }
    fn scroll_to_request(
        &self,
        options: ScrollToOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = self.observation_store().get(&options.observation_id)?;
        self.require_operator(control, &stored.app)?;
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let result = native::precise_scroll(
            &stored,
            &options,
            || self.consume_observation(&stored, &options.observation_id, control),
            || self.ax_primitive_checkpoint(&stored, control),
        )?;
        self.action_successor(&stored, result, control, None)
    }
    fn context_menu_request(
        &self,
        options: ContextMenuOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = self.observation_store().get(&options.observation_id)?;
        self.context_menu_with_stored(
            stored,
            &options.observation_id,
            &options.element_id,
            options.path,
            options.menu_method,
            options.delivery,
            control,
        )
    }
    #[allow(clippy::too_many_arguments)]
    fn context_menu_with_stored(
        &self,
        stored: StoredObservation,
        observation_id: &str,
        element_id: &str,
        path: Option<Vec<String>>,
        method: ContextMenuMethod,
        delivery: KeyDelivery,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        self.require_operator(control, &stored.app)?;
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let options = ContextMenuOptions {
            observation_id: observation_id.into(),
            element_id: element_id.into(),
            path,
            menu_method: method,
            delivery,
        };
        let foreground = matches!(delivery, KeyDelivery::ForegroundLease);
        let previous = foreground
            .then(native::hardware_pointer_location)
            .transpose()?;
        let lease = std::cell::RefCell::new(None);
        let result = native::context_menu(
            &stored,
            &options,
            previous,
            |point| {
                self.interventions
                    .expect_pointer(stored.app.pid, point.x, point.y)
            },
            || {
                if foreground {
                    *lease.borrow_mut() = Some(foreground::ForegroundLease::begin(
                        self.foreground_policy.clone(),
                        self.focus_guard.clone(),
                        &stored.app,
                        Duration::ZERO,
                        "context menu pointer lease",
                    )?);
                }
                self.consume_observation(&stored, observation_id, control)
            },
            || {
                self.ax_primitive_checkpoint(&stored, control)?;
                if let Some(lease) = lease.borrow().as_ref() {
                    lease.checkpoint()?;
                }
                Ok(())
            },
        )?;
        let mut result =
            self.settled_action_successor(&stored, result, control, lease.borrow().as_ref())?;
        if let Some(lease) = lease.into_inner() {
            result.foreground_lease = Some(lease.finish());
        }
        Ok(result)
    }
}
