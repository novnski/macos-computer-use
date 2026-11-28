impl LocalEngine {
    /// Exact ID and owner only, and safe to repeat after consumption, replacement or expiry.
    /// Foreign and missing IDs look the same, so this never discloses that an ID exists.
    fn revoke_system_authority(&self, id: &str, control: &RequestControl) {
        let mut store = self
            .system_authorities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if store.get(id).is_some_and(|authority| authority.session_id == control.session_id()) {
            store.remove(id);
        }
    }

    /// Called only after the lease entered Closing, so no later read of this lease can insert.
    pub(crate) fn forget_system_authorities(&self, session: &str) {
        self.system_authorities
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|_, authority| authority.session_id != session);
    }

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
            // Lock order: admission, then system authority. Closing can start cleanup before
            // every request sees cancellation, so check the lease phase with the insert itself.
            self.capture_admission.with_sessions(|sessions| {
                if sessions.sessions.get(control.session_id()).is_some_and(|lease| {
                    lease.phase != session_leases::LeasePhase::Live
                }) {
                    return Err(EngineError::CancelledBeforeDispatch);
                }
                let mut store = self
                    .system_authorities
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                control.check_live_before_dispatch()?;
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
                Ok(())
            })?;
        } else if snapshot.truncated {
            snapshot.read_diagnostic = native::take_window_read_gap(app.pid);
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
        let placement = if matches!(options.action, SystemAction::MoveToAgentDisplay { .. }) {
            let data = self.desktop.read(
                crate::DesktopReadOptions::Placement {
                    agent_pids: vec![app.pid],
                    limit: 2000,
                },
                control,
            )?;
            let display = data["agentDisplay"]
                .as_u64()
                .and_then(|id| u32::try_from(id).ok())
                .ok_or_else(|| EngineError::Remote {
                    code: "no_agent_display".into(),
                    message: format!(
                        "No other agent display is available ({})",
                        data["placement"]["reason"]
                            .as_str()
                            .unwrap_or("placement_unavailable")
                    ),
                    outcome: Outcome::Refused,
                })?;
            Some((display, data["placement"].clone()))
        } else {
            None
        };
        let resolved_action = match (&options.action, &placement) {
            (SystemAction::MoveToAgentDisplay { window_id }, Some((display_id, _))) => {
                SystemAction::MoveToDisplay {
                    window_id: window_id.clone(),
                    display_id: *display_id,
                }
            }
            _ => options.action.clone(),
        };
        let activating = matches!(
            options.action,
            SystemAction::Activate
                | SystemAction::Fullscreen {
                    allow_space_switch: true,
                    ..
                }
        );
        let space_switch = matches!(
            options.action,
            SystemAction::Fullscreen {
                allow_space_switch: true,
                ..
            }
        );
        let starting = matches!(options.action, SystemAction::Start);
        let previous_space = starting.then(|| self.focus_guard.capture_space()).flatten();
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
            &resolved_action,
            control,
            |dispatched| {
                control.check_before_dispatch()?;
                self.require_operator(control, app)?;
                if let Some((expected, _)) = &placement {
                    let current = self.desktop.read(
                        crate::DesktopReadOptions::Placement {
                            agent_pids: vec![app.pid],
                            limit: 2000,
                        },
                        control,
                    )?;
                    if current["agentDisplay"].as_u64() != Some(u64::from(*expected)) {
                        return Err(EngineError::ElementChanged);
                    }
                }
                self.interventions.validate(&authority.intervention)?;
                // Activation is observation-free: its own fresh read must not recover a session
                // that explicitly observed this app before user input ("action refresh cannot
                // recover"). That session observes again first.
                if activating && app.pid > 0 {
                    self.interventions
                        .require_session_acknowledged(control.session_id(), app.pid)?;
                }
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
                if dispatched && app.pid > 0 {
                    self.structured.require_public_look_after(app.pid);
                    self.observation_store().retire_app(app.pid);
                }
                if app.pid > 0 {
                    *action_focus
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) =
                        Some(self.focus_guard.begin(control.session_id(), app));
                }
                if activating {
                    self.focus_guard.allow(
                        app.pid,
                        Duration::from_secs(if space_switch { 20 } else { 8 }),
                    );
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
        if activation_allowed
            && (!space_switch || result.as_ref().is_ok_and(|value| value.confirmed))
        {
            self.focus_guard.disallow(app.pid);
        }
        result.map(|mut result| {
            result.placement = placement.map(|(_, data)| data);
            result
        })
    }
}
