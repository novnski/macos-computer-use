impl EngineRequest {
    /// The input observation only; never inspect a result or mint replacement authority.
    pub fn diagnostic_observation_id(&self) -> Option<&str> {
        match self {
            Self::ActionContract(options) => options.request.diagnostic_observation_id(),
            Self::ObservationPublished { observation_id, .. }
            | Self::ObservationMenu { observation_id, .. } => Some(observation_id),
            Self::ObserveRefresh { observation_id, .. } => observation_id.as_deref(),
            Self::CompatibilityAction(options) => Some(&options.observation_id),
            Self::Press(options) => Some(&options.observation_id),
            Self::PressKey(options) => options.observation_id.as_deref(),
            Self::Click(options) => Some(&options.observation_id),
            Self::MovePointer(options) => Some(&options.observation_id),
            Self::Scroll(options) => Some(&options.observation_id),
            Self::Drag(options) => Some(&options.observation_id),
            Self::AxAction(options) => Some(&options.observation_id),
            Self::SecondaryAction(options) => Some(&options.observation_id),
            Self::ScrollTo(options) => Some(&options.observation_id),
            Self::ContextMenu(options) => Some(&options.observation_id),
            Self::SetValue(options) => Some(&options.observation_id),
            Self::SelectText(options) => Some(&options.observation_id),
            Self::InsertText(options) => Some(&options.observation_id),
            Self::TypeText(options) => Some(&options.observation_id),
            Self::Batch(options) | Self::Workflow(options) => Some(&options.observation_id),
            Self::NativeBatch(options) => options.get("observationId").and_then(serde_json::Value::as_str),
            _ => None,
        }
    }
}

pub trait EngineService: Send + Sync {
    fn read_capture_artifact(&self, artifact: &crate::CaptureArtifact, trace: TraceContext, control: RequestControl) -> Result<Vec<u8>, EngineError> {
        crate::capture_artifact_client::read(self, artifact, trace, control)
    }
    fn validate_capture_artifact(&self, artifact: &crate::CaptureArtifact, trace: TraceContext, control: RequestControl) -> Result<(), EngineError> {
        crate::capture_artifact_client::validate(self, artifact, trace, control)
    }
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError>;

    /// Public transport adapters may add passive, session-bound diagnostics after all
    /// internal EngineError matching has finished. This hook never grants authority.
    fn decorate_public_error(
        &self,
        _observation_id: Option<&str>,
        _control: &RequestControl,
        error: EngineError,
    ) -> EngineError {
        error
    }

    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError> {
        self.handle_controlled(request, trace, RequestControl::unbounded())
    }

    /// After `SessionDisconnected`, wait (bounded) until that session's native teardown, such as
    /// discarding a cancelled recording's partial file, has finished. An embedded engine ends
    /// with its host process, which must not exit first. App-owned engines keep running and
    /// finish teardown themselves, so the default returns at once.
    fn settle_session_cleanup(&self, _session: &str, _timeout: std::time::Duration) -> bool {
        true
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
