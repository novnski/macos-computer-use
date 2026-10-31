impl LocalEngine {
    fn system_read(
        &self,
        options: SystemReadOptions,
        control: &RequestControl,
    ) -> Result<SystemSnapshot, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        control.check_before_dispatch()?;
        // Launch plans monitor the currently focused process while the new process does not exist.
        let monitor_pid = match &options {
            SystemReadOptions::App { target } => {
                let app = native::system_resolve_target(target)?;
                self.require_operator(control, &app)?;
                app.pid
            }
            SystemReadOptions::Launch { .. } => {
                native::applications()?.frontmost.map_or(0, |app| app.pid)
            }
            SystemReadOptions::Topology => {
                return native::system_read(&options, control).map(|(snapshot, _, _)| snapshot);
            }
        };
        if monitor_pid <= 0 {
            return Err(EngineError::InterventionMonitorUnavailable);
        }
        let read = self.interventions.begin(monitor_pid);
        let (mut snapshot, identity, launch) = native::system_read(&options, control)?;
        let Some(app) = snapshot.app.as_ref() else {
            return Ok(snapshot);
        };
        self.require_operator(control, app)?;
        let intervention = self.interventions.finish(read, true);
        control.check_before_dispatch()?;
        snapshot.intervention = Some(intervention.clone());
        if !snapshot.truncated && !intervention.requires_requery {
            let id = Uuid::new_v4().to_string();
            snapshot.observation_id = Some(id.clone());
            let mut store = self
                .system_authorities
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            store.retain(|_, value| {
                value.created.elapsed() < DEFAULT_OBSERVATION_TTL
                    && (value.session_id != control.session_id()
                        || value.snapshot.app.as_ref().is_none_or(|existing| {
                            existing.pid != app.pid || existing.bundle_id != app.bundle_id
                        }))
            });
            if store.len() >= MAX_ACTIVE_OBSERVATIONS {
                store.clear();
            }
            store.insert(
                id,
                system::SystemAuthority {
                    created: Instant::now(),
                    session_id: control.session_id().to_string(),
                    snapshot: snapshot.clone(),
                    identity,
                    launch,
                    intervention,
                },
            );
        }
        Ok(snapshot)
    }

    fn system_action(
        &self,
        options: SystemActionOptions,
        control: &RequestControl,
    ) -> Result<SystemActionResult, EngineError> {
        let authority = self
            .system_authorities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&options.observation_id)
            .filter(|value| {
                value.session_id == control.session_id()
                    && value.created.elapsed() < DEFAULT_OBSERVATION_TTL
            })
            .cloned()
            .ok_or(EngineError::StaleObservation)?;
        let app = authority
            .snapshot
            .app
            .as_ref()
            .ok_or(EngineError::StaleObservation)?;
        self.require_operator(control, app)?;
        let activating = matches!(options.action, SystemAction::Activate | SystemAction::Fullscreen { allow_space_switch: true, .. });
        let space_switch=matches!(options.action,SystemAction::Fullscreen{allow_space_switch:true,..});
        let starting = matches!(options.action, SystemAction::Start);
        let previous_space=starting.then(native::desktop_focus_baseline).flatten();
        let previous_pid = starting
            .then(|| {
                native::applications()
                    .ok()
                    .and_then(|value| value.frontmost)
                    .map(|app| app.pid)
            })
            .flatten();
        if activating {
            self.foreground_policy.authorize("system_activate")?;
        }
        let mut activation_allowed = false;
        let action_focus = Mutex::new(None);
        // Keep the causal focus guard alive for the whole launch, including slow launches.
        let background_focus = Mutex::new(None);
        let result = native::system_action(
            &authority,
            &options.action,
            control,
            || {
                control.check_before_dispatch()?;
                self.require_operator(control, app)?;
                self.interventions.validate(&authority.intervention)?;
                if starting
                    && native::applications()?
                        .frontmost
                        .is_none_or(|front| front.pid != authority.intervention.pid)
                {
                    return Err(EngineError::UserInterventionRequiresObservation);
                }
                if activating {
                    self.foreground_policy.authorize("system_activate")?;
                }
                let mut store = self
                    .system_authorities
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if !store.get(&options.observation_id).is_some_and(|value| {
                    value.session_id == control.session_id()
                        && value.created.elapsed() < DEFAULT_OBSERVATION_TTL
                }) {
                    return Err(EngineError::StaleObservation);
                }
                store.remove(&options.observation_id);
                drop(store);
                if app.pid > 0 {
                    *action_focus
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(self.focus_guard.begin(control.session_id(), app));
                }
                if activating {
                    self.focus_guard.allow(app.pid, Duration::from_secs(if space_switch{20}else{8}));
                    activation_allowed = true;
                }
                Ok(())
            },
            || {
                control.check_after_dispatch()?;
                self.require_operator(control, app)?;
                if activating {
                    self.foreground_policy.authorize("system_activate")?;
                }
                self.interventions.validate(&authority.intervention)
            },
            |launched| {
                let guard = self.focus_guard.track_background_launch(
                    control.session_id(),
                    launched,
                    previous_pid,
                    previous_space.clone(),
                );
                *background_focus
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(guard);
            },
        );
        // Explicit activation may remain in front; a background launch is immediately enrolled in
        // the focus guard as soon as its exact process has been observed.
        if let Ok(value) = &result
            && activating
            && value.confirmed
        {
            self.focus_guard.confirm_explicit_activation(app.pid);
        }
        if activation_allowed && (!space_switch || result.as_ref().is_ok_and(|value|value.confirmed)) {
            self.focus_guard.disallow(app.pid);
        }
        result
    }
}
