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
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::perform_action(&stored, element_id, action, || {
            self.consume_observation(&stored, observation_id, control)
        })?;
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
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::set_value(&stored, element_id, text, || {
            self.consume_observation(&stored, observation_id, control)
        })?;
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
