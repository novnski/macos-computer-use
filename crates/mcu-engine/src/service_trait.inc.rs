pub trait EngineService: Send + Sync {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError>;

    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError> {
        self.handle_controlled(request, trace, RequestControl::unbounded())
    }

    fn snapshot(&self, trace: TraceContext) -> Result<EngineSnapshot, EngineError> {
        match self.handle(EngineRequest::Snapshot, trace)? {
            EngineResponse::Snapshot(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "snapshot request returned a mismatched response".to_string(),
            )),
        }
    }

    fn observe(
        &self,
        options: ObserveOptions,
        trace: TraceContext,
    ) -> Result<Observation, EngineError> {
        match self.handle(EngineRequest::Observe(options), trace)? {
            EngineResponse::Observe(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "observe request returned a mismatched response".to_string(),
            )),
        }
    }

    fn capture(
        &self,
        options: CaptureOptions,
        trace: TraceContext,
    ) -> Result<ScreenCapture, EngineError> {
        match self.handle(EngineRequest::Capture(options), trace)? {
            EngineResponse::Capture(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "capture request returned a mismatched response".to_string(),
            )),
        }
    }

    fn press(
        &self,
        options: PressOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::Press(options), trace)? {
            EngineResponse::Press(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "press request returned a mismatched response".to_string(),
            )),
        }
    }

    fn press_key(
        &self,
        options: PressKeyOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::PressKey(options), trace)? {
            EngineResponse::PressKey(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "press-key request returned a mismatched response".to_string(),
            )),
        }
    }

    fn ax_action(
        &self,
        options: AxActionOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::AxAction(options), trace)? {
            EngineResponse::AxAction(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "AX action request returned a mismatched response".to_string(),
            )),
        }
    }

    fn set_value(
        &self,
        options: SetValueOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::SetValue(options), trace)? {
            EngineResponse::SetValue(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "set-value request returned a mismatched response".to_string(),
            )),
        }
    }

    fn select_text(
        &self,
        options: SelectTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::SelectText(options), trace)? {
            EngineResponse::SelectText(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "select-text request returned a mismatched response".to_string(),
            )),
        }
    }

    fn insert_text(
        &self,
        options: InsertTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::InsertText(options), trace)? {
            EngineResponse::InsertText(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "insert-text request returned a mismatched response".to_string(),
            )),
        }
    }

    fn type_text(
        &self,
        options: TypeTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::TypeText(options), trace)? {
            EngineResponse::TypeText(value) => Ok(value),
            _ => Err(EngineError::Transport(
                "type-text request returned a mismatched response".to_string(),
            )),
        }
    }
}
