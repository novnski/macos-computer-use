fn late_action_interrupted(error: EngineError, late: &LateAction) -> EngineError {
    let code = error.code().to_string();
    let cause = match &error {
        EngineError::SuccessorInterrupted(reason) | EngineError::ForegroundLeaseInterrupted(reason) => reason.clone(),
        _ => code.clone(),
    };
    EngineError::Structured {
        code: code.clone(),
        message: "AXPress was attempted and timed out; follow-up was interrupted. Its effect is unknown; observe before deciding and do not replay.".into(),
        details: serde_json::json!({
            "outcome":"unknown", "replay":false, "requiresObservation":true,
            "postDispatch":true, "lateAction":late, "followupCode":cause,
        }),
    }
}

fn late_without_authority(mut result: ActionResult, code: &str) -> ActionResult {
    result.requires_observation = true;
    result.observation_id = None;
    result.expires_in_ms = None;
    result.elements = None;
    result.truncated = None;
    result.effect = None;
    result.post_read_error = Some(code.to_string());
    result
}

impl LocalEngine {
    fn observation_store(&self) -> MutexGuard<'_, ObservationStore> {
        self.observations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn observed_action(
        &self,
        observation_id: &str,
        element_id: &str,
        action: ObservedAction,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        // Clone the bounded metadata and drop the lookup guard before validation. The consume
        // closure takes its own short guard immediately before native dispatch.
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        if stored.owner_session != control.session_id() {
            return Err(EngineError::StaleObservation);
        }
        self.require_operator(control, &stored.app)?;
        control.check_before_dispatch()?;
        let dock_item = matches!(action, ObservedAction::Press)
            && stored.elements.iter().find(|row| row.id == element_id)
                .is_some_and(|row| row.role.as_deref() == Some("AXDockItem"));
        if dock_item {
            self.foreground_policy.authorize("Dock item")?;
        }
        // Optional identity has no effect on normal presses. If AXPress becomes late, it is
        // required before publishing any fresh successor for the original process.
        let late_identity = if matches!(action, ObservedAction::Press) {
            native::late_app_identity(&stored.app).ok()
        } else {
            None
        };
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::perform_action(&stored, element_id, action, || {
            if dock_item {
                self.foreground_policy.authorize("Dock item")?;
            }
            self.consume_observation(&stored, observation_id, control)
        })?;
        if let Some(late) = result.late_action.clone() {
            // Shared AXauthority gate: mark once before any post-timeout read. Publication ACK
            // is owned by the shared authority layer, not by this action.
            self.structured.require_public_look_after(stored.app.pid);
            self.successor_checkpoint(control, &stored.app, &stored.intervention, None)
                .map_err(|error| late_action_interrupted(error, &late))?;
            let Some(identity) = late_identity.as_ref() else {
                return Ok(late_without_authority(result, "late_identity_unavailable"));
            };
            if let Err(error) = native::validate_late_app_identity(identity) {
                self.successor_checkpoint(control, &stored.app, &stored.intervention, None)
                    .map_err(|error| late_action_interrupted(error, &late))?;
                return Ok(late_without_authority(result, error.code()));
            }
            let mut fresh = self.settled_action_successor(&stored, result, control, None)
                .map_err(|error| late_action_interrupted(error, &late))?;
            if let Err(error) = native::validate_late_app_identity(identity) {
                if let Some(id) = fresh.observation_id.as_deref() {
                    self.observation_store().retire(id);
                }
                self.successor_checkpoint(control, &stored.app, &stored.intervention, None)
                    .map_err(|error| late_action_interrupted(error, &late))?;
                fresh = late_without_authority(fresh, error.code());
            }
            // A fresh read may show changes, but the timed-out AX request's causal effect
            // remains unknown even when its successor observation is safe to publish.
            fresh.effect = None;
            return Ok(fresh);
        }
        if matches!(action, ObservedAction::Press) {
            self.settled_action_successor(&stored, result, control, None)
        } else {
            self.action_successor(&stored, result, control, None)
        }
    }

    fn observed_set_value(
        &self,
        observation_id: &str,
        element_id: &str,
        text: &str,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        // Validate ownership before policy, live AX reads, numeric error text, or no-op success.
        if stored.owner_session != control.session_id() {
            return Err(EngineError::StaleObservation);
        }
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::set_value(
            &stored,
            element_id,
            text,
            || self.consume_observation(&stored, observation_id, control),
            || self.ax_primitive_checkpoint(&stored, control),
        )?;
        // A successful zero-dispatch result still grants a successor. Atomically retire its
        // original owner token first, so a stale/concurrent no-op cannot mint new authority.
        if !result.dispatched {
            self.consume_observation(&stored, observation_id, control)?;
        }
        self.action_successor(&stored, result, control, None)
    }

    fn observed_select_text(
        &self,
        options: &SelectTextOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::select_text(&stored, options, || {
            self.consume_observation(&stored, &options.observation_id, control)
        })?;
        self.action_successor(&stored, result, control, None)
    }

    fn observed_insert_text(
        &self,
        options: &InsertTextOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::insert_text(&stored, options, || {
            self.consume_observation(&stored, &options.observation_id, control)
        })?;
        self.action_successor(&stored, result, control, None)
    }

}
