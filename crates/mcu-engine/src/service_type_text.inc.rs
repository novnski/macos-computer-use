impl LocalEngine {
    pub fn type_text(
        &self,
        options: TypeTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::TypeText(options), trace)? {
            EngineResponse::TypeText(result) => Ok(result),
            _ => unreachable!("type-text request returned the wrong response"),
        }
    }

    fn observed_type_text(
        &self,
        options: &TypeTextOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        self.require_operator(control, &stored.app)?;
        let _focus = self.focus_guard.begin(control.session_id(), &stored.app);
        let result = native::type_text(
            &stored,
            options,
            || self.consume_observation(&stored, &options.observation_id, control),
            || self.successor_checkpoint(control, &stored.app, &stored.intervention, None),
        )?;
        if result.typing.as_ref().is_some_and(|typing| typing.verified) {
            self.settled_action_successor(&stored, result, control, None)
        } else {
            self.successor_checkpoint(control, &stored.app, &stored.intervention, None)?;
            Ok(result)
        }
    }
}
