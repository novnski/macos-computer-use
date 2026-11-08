impl LocalEngine {
    /// Shortcut refusals name the route the user's policy allows, never "activate the app".
    fn shortcut_front_route(&self) -> &'static str {
        if matches!(self.foreground_policy.status().mode, ForegroundMode::Never) {
            "The user's foreground policy is \"never\", so the app stays in the background; use a menu command (macos_menu) or ask the user."
        } else {
            "Pass foreground: \"lease\" (or delivery \"foreground\") to send it with the app in front for this action; the user's app comes back afterwards."
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn compatibility_press_key(
        &self,
        stored: StoredObservation,
        observation_id: &str,
        element_id: &str,
        key: &str,
        duration_ms: u64,
        delivery: KeyDelivery,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let focused = stored.elements.iter().find(|row| row.id == element_id);
        if focused.is_some_and(|row| row.secure)
            || stored
                .elements
                .iter()
                .any(|row| row.focused == Some(true) && row.secure)
        {
            return Err(EngineError::SecureField);
        }
        if focused.is_some_and(|row| row.focused != Some(true)) {
            return Err(EngineError::NoFocusedElement);
        }
        let normalized = key.trim().to_lowercase();
        let parts = normalized.split('+').collect::<Vec<_>>();
        let select_all = parts.len() == 2
            && matches!(parts[0], "cmd" | "command" | "meta" | "super")
            && parts[1] == "a";
        #[cfg(target_os = "macos")]
        if duration_ms == 0
            && select_all
            && let Some(focused) = focused
            && let Some(prepared) = native::prepare_select_all(&stored, &focused.id, control)?
        {
            let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
            let lease = RefCell::new(None);
            let result = native::execute_select_all(
                &stored,
                prepared,
                control,
                || {
                    if matches!(delivery, KeyDelivery::ForegroundLease) {
                        *lease.borrow_mut() = Some(foreground::ForegroundLease::begin(
                            self.foreground_policy.clone(),
                            self.focus_guard.clone(),
                            &stored.app,
                            Duration::ZERO,
                            "select all lease",
                        )?);
                    }
                    self.consume_observation(&stored, observation_id, control)
                },
                || {
                    self.pointer_checkpoint(
                        control,
                        &stored.app,
                        &stored.intervention,
                        lease.borrow().as_ref(),
                    )
                },
            )?;
            let mut result =
                self.settled_action_successor(&stored, result, control, lease.borrow().as_ref())?;
            if let Some(lease) = lease.into_inner() {
                result.foreground_lease = Some(lease.finish());
            }
            return Ok(result);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = select_all;
        if duration_ms == 0
            && matches!(delivery, KeyDelivery::Background)
            && focus::frontmost_pid() != Some(stored.app.pid)
        {
            let command = parts
                .iter()
                .take(parts.len().saturating_sub(1))
                .any(|part| {
                    matches!(
                        *part,
                        "cmd" | "command" | "meta" | "super" | "ctrl" | "control"
                    )
                });
            let editing = parts.last().is_some_and(|key| {
                matches!(
                    *key,
                    "left"
                        | "right"
                        | "up"
                        | "down"
                        | "home"
                        | "end"
                        | "pageup"
                        | "pagedown"
                        | "backspace"
                        | "delete"
                        | "forwarddelete"
                        | "return"
                        | "enter"
                        | "tab"
                        | "escape"
                        | "esc"
                        | "space"
                )
            });
            if command {
                let prepared = native::prepare_menu_key(&stored.app, key, || {
                    control.check_before_dispatch()?;
                    self.require_operator(control, &stored.app)?;
                    self.interventions.validate(&stored.intervention)
                });
                match prepared {
                    Ok(prepared)=>{
                        let _focus=self.focus_guard.begin(control.session_id(),&stored.app);
                        let result=native::press_prepared_menu_key(prepared,||self.consume_observation(&stored,observation_id,control))?;
                        return self.settled_action_successor(&stored,result,control,None);
                    }
                    Err(EngineError::MenuItemDisabled(path)) if !editing=>return Err(EngineError::Remote{code:"shortcut_disabled".into(),message:format!("The app reports the shortcut disabled ({path}); nothing was sent. {}",self.shortcut_front_route()),outcome:Outcome::Refused}),
                    Err(EngineError::MenuShortcutNotFound(_)|EngineError::MenuBarUnavailable) if !editing=>return Err(EngineError::Remote{code:"shortcut_requires_foreground".into(),message:format!("No app menu command matches this background shortcut; nothing was sent. {}",self.shortcut_front_route()),outcome:Outcome::Refused}),
                    Err(EngineError::MenuItemDisabled(_)|EngineError::MenuShortcutNotFound(_)|EngineError::MenuBarUnavailable)=>{},
                    Err(error)=>return Err(error),
                }
            }
        }
        let direct = matches!(delivery, KeyDelivery::Background)
            && (foreground_auto_direct()
                || (duration_ms == 0 && focus::frontmost_pid() == Some(stored.app.pid)));
        self.press_key_with_stored(
            stored,
            observation_id,
            key,
            duration_ms,
            if direct {
                KeyDelivery::ForegroundLease
            } else {
                delivery
            },
            !direct,
            Some(element_id),
            control,
        )
    }
}
