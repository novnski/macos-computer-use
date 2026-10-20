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
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::click(
            &stored,
            &options,
            || self.consume_observation(&stored, &options.observation_id, control),
            || self.pointer_checkpoint(control, &stored.app, &stored.intervention),
        )?;
        Ok(self.action_successor(&stored, result))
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
        self.require_operator(control, &stored.app)?;
        let _focus = self
            .focus_guard
            .begin(control.session_id(), &stored.app);
        let result = native::move_pointer(
            &stored,
            &options,
            || self.consume_observation(&stored, &options.observation_id, control),
            || self.pointer_checkpoint(control, &stored.app, &stored.intervention),
        )?;
        Ok(self.action_successor(&stored, result))
    }

    fn pointer_checkpoint(
        &self,
        control: &RequestControl,
        app: &RunningApplication,
        intervention: &InterventionStatus,
    ) -> Result<(), EngineError> {
        control.check_after_dispatch()?;
        self.require_operator(control, app)
            .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().to_string()))?;
        self.interventions.validate(intervention)
    }
}
