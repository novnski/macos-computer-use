pub(crate) fn foreground_auto_direct() -> bool {
    action_contract::current()
        .is_some_and(|(options, _)| options.foreground_auto && options.require_frontmost)
}

impl LocalEngine {
    /// Resolve the retained foreground intent before the idle wait and native input lock.
    /// This does not activate the app or consume its observation.
    fn resolve_contract_foreground_auto(
        &self,
        mut request: EngineRequest,
        control: &RequestControl,
    ) -> Result<EngineRequest, EngineError> {
        let EngineRequest::ActionContract(contract) = &mut request else {
            return Ok(request);
        };
        if !contract.options.foreground_auto {
            return Ok(request);
        }
        contract.options.validate()?;
        control.check_before_dispatch()?;
        // A target-only key request can only resolve an exact enabled app-menu command.
        // Preserve that background AXPress route even when the caller asks for automatic
        // foreground delivery; never convert it into a focused key or implicit lease.
        if matches!(contract.request.as_ref(), EngineRequest::PressKey(key)
            if key.observation_id.is_none()
                && key.target.is_some()
                && key.duration_ms == 0
                && matches!(key.delivery, KeyDelivery::Background))
            && !contract.options.require_frontmost
            && contract.options.lease_idle_ms.is_none()
            && contract.options.lease_timeout_ms.is_none()
        {
            contract.options.foreground_auto = false;
            return Ok(request);
        }
        let mut wire = serde_json::to_value(&contract.request).map_err(|_| {
            EngineError::InvalidInput("foreground delivery request cannot be encoded".into())
        })?;
        let stored = self.contract_observation(contract.request.as_ref(), control)?
            .ok_or_else(|| EngineError::InvalidInput("foreground delivery requires an observation".into()))?;
        let method = wire["method"].as_str().unwrap_or_default();
        let operation = if method == "compatibility_action" {
            wire["operation"]["kind"].as_str().unwrap_or_default()
        } else {
            method
        };
        if matches!(
            operation,
            "press"
                | "set_value"
                | "select_text"
                | "insert_text"
                | "ax_action"
                | "secondary_action"
                | "scroll_to"
                | "precise_scroll"
                | "menu_invoke"
                | "observation_menu"
                | "system_action"
        ) {
            return Ok(request);
        }
        if !matches!(
            operation,
            "click"
                | "key"
                | "press_key"
                | "type_text"
                | "paste"
                | "scroll"
                | "drag"
                | "hover"
                | "move_pointer"
                | "context_menu"
        ) {
            return Err(EngineError::InvalidInput(
                "foregroundAuto does not apply to this action".into(),
            ));
        }
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let front = app_activation::frontmost_pid() == Some(stored.app.pid);
        if contract.options.require_frontmost && !front {
            return Err(EngineError::Remote {
                code: "app_not_frontmost".into(),
                message: "Foreground delivery requires the observed app already in front".into(),
                outcome: Outcome::Refused,
            });
        }
        let needs_hardware = if front {
            #[cfg(target_os = "macos")]
            {
                native::foreground_pointer_lease_needed(&stored, &wire, control)?
            }
            #[cfg(not(target_os = "macos"))]
            {
                return Err(EngineError::UnsupportedPlatform);
            }
        } else {
            false
        };
        let lease = !front || needs_hardware;
        // Under Never the upgrade can never run: refuse before the idle wait and name the route
        // the policy still allows (docs/features/tool-loop.md, "Foreground delivery").
        if lease && matches!(self.foreground_policy.status().mode, ForegroundMode::Never) {
            return Err(EngineError::ForegroundBlocked(
                "delivery \"foreground\" needs the app in front and foreground mode Never does not allow it; use delivery \"background\" or ask the user".into(),
            ));
        }
        if !lease {
            contract.options.require_frontmost = true;
        }
        let delivery = if lease { "foreground_lease" } else { "background" };
        if method == "compatibility_action" {
            wire["operation"]["delivery"] = serde_json::json!(delivery);
        } else {
            wire["delivery"] = serde_json::json!(delivery);
        }
        *contract.request = serde_json::from_value(wire).map_err(|_| {
            EngineError::InvalidInput("foreground delivery does not apply to these fields".into())
        })?;
        Ok(request)
    }
}
