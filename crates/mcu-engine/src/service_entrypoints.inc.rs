impl LocalEngine {
    pub fn snapshot(&self, trace: TraceContext) -> Result<EngineSnapshot, EngineError> {
        match self.handle(EngineRequest::Snapshot, trace)? {
            EngineResponse::Snapshot(snapshot) => Ok(snapshot),
            _ => unreachable!("snapshot request returned the wrong response"),
        }
    }

    pub fn observe(
        &self,
        options: ObserveOptions,
        trace: TraceContext,
    ) -> Result<Observation, EngineError> {
        match self.handle(EngineRequest::Observe(options), trace)? {
            EngineResponse::Observe(observation) => Ok(observation),
            _ => unreachable!("observe request returned the wrong response"),
        }
    }

    pub fn capture(
        &self,
        options: CaptureOptions,
        trace: TraceContext,
    ) -> Result<ScreenCapture, EngineError> {
        match self.handle(EngineRequest::Capture(options), trace)? {
            EngineResponse::Capture(capture) => Ok(capture),
            _ => unreachable!("capture request returned the wrong response"),
        }
    }

    pub fn press(
        &self,
        options: PressOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::Press(options), trace)? {
            EngineResponse::Press(result) => Ok(result),
            _ => unreachable!("press request returned the wrong response"),
        }
    }

    pub fn press_key(
        &self,
        options: PressKeyOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::PressKey(options), trace)? {
            EngineResponse::PressKey(result) => Ok(result),
            _ => unreachable!("press-key request returned the wrong response"),
        }
    }

    pub fn ax_action(
        &self,
        options: AxActionOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::AxAction(options), trace)? {
            EngineResponse::AxAction(result) => Ok(result),
            _ => unreachable!("AX action request returned the wrong response"),
        }
    }

    pub fn set_value(
        &self,
        options: SetValueOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::SetValue(options), trace)? {
            EngineResponse::SetValue(result) => Ok(result),
            _ => unreachable!("set-value request returned the wrong response"),
        }
    }

    pub fn select_text(
        &self,
        options: SelectTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::SelectText(options), trace)? {
            EngineResponse::SelectText(result) => Ok(result),
            _ => unreachable!("select-text request returned the wrong response"),
        }
    }

    pub fn insert_text(
        &self,
        options: InsertTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::InsertText(options), trace)? {
            EngineResponse::InsertText(result) => Ok(result),
            _ => unreachable!("insert-text request returned the wrong response"),
        }
    }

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
