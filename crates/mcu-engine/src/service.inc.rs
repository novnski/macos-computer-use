#[derive(Clone)]
pub struct LocalEngine {
    telemetry: Telemetry,
    observations: Arc<Mutex<ObservationStore>>,
    interventions: Arc<intervention::InterventionMonitor>,
    operator: Arc<operator::OperatorState>,
}

impl LocalEngine {
    pub fn new(telemetry: Telemetry) -> Self {
        Self::with_observation_ttl(telemetry, DEFAULT_OBSERVATION_TTL)
    }

    pub fn with_observation_ttl(telemetry: Telemetry, ttl: Duration) -> Self {
        Self {
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
            interventions: Arc::new(intervention::InterventionMonitor::new()),
            operator: Arc::new(operator::OperatorState::default()),
        }
    }

    pub fn apply_operator_command(&self, command: OperatorCommand) {
        self.operator.apply(command);
    }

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
        let result = native::perform_action(&stored, element_id, action, || {
            self.consume_observation(&stored, observation_id, control)
        })?;
        Ok(self.action_successor(&stored, result))
    }

    fn observed_press_key(
        &self,
        observation_id: &str,
        key: &str,
        duration_ms: u64,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        let result = native::press_key(
            &stored,
            key,
            duration_ms,
            || self.consume_observation(&stored, observation_id, control),
            || {
                control.check_after_dispatch()?;
                self.interventions.validate(&stored.intervention)
            },
        )?;
        Ok(self.action_successor(&stored, result))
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
        let result = native::set_value(&stored, element_id, text, || {
            self.consume_observation(&stored, observation_id, control)
        })?;
        Ok(self.action_successor(&stored, result))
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
        let result = native::select_text(&stored, options, || {
            self.consume_observation(&stored, &options.observation_id, control)
        })?;
        Ok(self.action_successor(&stored, result))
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
        let result = native::insert_text(&stored, options, || {
            self.consume_observation(&stored, &options.observation_id, control)
        })?;
        Ok(self.action_successor(&stored, result))
    }

    fn action_successor(
        &self,
        stored: &StoredObservation,
        mut result: ActionResult,
    ) -> ActionResult {
        let next_options = ObserveOptions::bounded(
            AppTarget::Pid {
                pid: stored.app.pid,
            },
            stored.options.limit,
            stored.options.max_depth,
        );
        let next_observation_id = Uuid::new_v4().to_string();
        let ttl = { self.observation_store().ttl };
        let intervention_read = self.interventions.begin(stored.app.pid);
        match native::observe(&next_options, next_observation_id, ttl, None) {
            Ok(mut observation) => {
                observation.intervention = self.interventions.finish(intervention_read, true);
                result.effect = Some(classify_effect(&stored.elements, &observation.elements));
                result.requires_observation = false;
                result.observation_id = Some(observation.observation_id.clone());
                result.expires_in_ms = Some(observation.expires_in_ms);
                result.elements = Some(observation.elements.clone());
                result.truncated = Some(observation.truncated);
                result.intervention = Some(observation.intervention.clone());
                self.observation_store().insert(
                    observation.observation_id.clone(),
                    &observation,
                    next_options,
                );
            }
            Err(error) => {
                let _ = self.interventions.finish(intervention_read, false);
                // The action already returned success. A failed paired read cannot turn it into a
                // replayable error or claim that its effect is known.
                result.post_read_error = Some(error.code().to_string());
            }
        }
        result
    }

    fn consume_observation(
        &self,
        stored: &StoredObservation,
        observation_id: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        self.interventions.validate(&stored.intervention)?;
        if self.observation_store().consume(observation_id) {
            Ok(())
        } else {
            Err(EngineError::StaleObservation)
        }
    }

    fn guarded_observe(
        &self,
        options: ObserveOptions,
        control: &RequestControl,
    ) -> Result<Observation, EngineError> {
        let observation_id = Uuid::new_v4().to_string();
        let ttl = { self.observation_store().ttl };
        let resolved = native::resolve_target(&options.target)?;
        let options = ObserveOptions::bounded(
            AppTarget::Pid { pid: resolved.pid },
            options.limit,
            options.max_depth,
        );
        let intervention_read = self.interventions.begin(resolved.pid);
        match native::observe(&options, observation_id, ttl, Some(control)) {
            Ok(mut observation) => {
                observation.intervention = self.interventions.finish(intervention_read, true);
                self.observation_store().insert(
                    observation.observation_id.clone(),
                    &observation,
                    options,
                );
                Ok(observation)
            }
            Err(error) => {
                let _ = self.interventions.finish(intervention_read, false);
                Err(error)
            }
        }
    }
}

impl EngineService for LocalEngine {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        let operation = match request {
            EngineRequest::Snapshot => "engine.snapshot",
            EngineRequest::Permissions => "engine.permissions",
            EngineRequest::Applications => "engine.applications",
            EngineRequest::Observe(_) => "engine.observe",
            EngineRequest::Capture(_) => "engine.capture",
            EngineRequest::Press(_) => "engine.press",
            EngineRequest::PressKey(_) => "engine.press_key",
            EngineRequest::AxAction(_) => "engine.ax_action",
            EngineRequest::SetValue(_) => "engine.set_value",
            EngineRequest::SelectText(_) => "engine.select_text",
            EngineRequest::InsertText(_) => "engine.insert_text",
            EngineRequest::OperatorStatus { .. } => "engine.operator_status",
            EngineRequest::TurnEnded { .. } => "engine.turn_ended",
        };
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace);
        let result = if let Err(error) = control.check_before_dispatch() {
            Err(error)
        } else {
            match request {
            EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
            EngineRequest::Permissions => Ok(EngineResponse::Permissions(native::permissions())),
            EngineRequest::Applications => native::applications().map(EngineResponse::Applications),
            EngineRequest::Observe(options) => self
                .guarded_observe(options, &control)
                .map(EngineResponse::Observe),
            EngineRequest::Capture(options) => {
                native::capture(&options).map(EngineResponse::Capture)
            }
            EngineRequest::Press(options) => self
                .observed_action(
                    &options.observation_id,
                    &options.element_id,
                    ObservedAction::Press,
                    &control,
                )
                .map(EngineResponse::Press),
            EngineRequest::PressKey(options) => self
                .observed_press_key(
                    &options.observation_id,
                    &options.key,
                    options.duration_ms,
                    &control,
                )
                .map(EngineResponse::PressKey),
            EngineRequest::AxAction(options) => self
                .observed_action(
                    &options.observation_id,
                    &options.element_id,
                    options.action,
                    &control,
                )
                .map(EngineResponse::AxAction),
            EngineRequest::SetValue(options) => self
                .observed_set_value(
                    &options.observation_id,
                    &options.element_id,
                    &options.text,
                    &control,
                )
                .map(EngineResponse::SetValue),
            EngineRequest::SelectText(options) => self
                .observed_select_text(&options, &control)
                .map(EngineResponse::SelectText),
            EngineRequest::InsertText(options) => self
                .observed_insert_text(&options, &control)
                .map(EngineResponse::InsertText),
            EngineRequest::OperatorStatus {
                session_id,
                target_key,
            } => Ok(EngineResponse::OperatorStatus(
                self.operator.status(&session_id, target_key.as_deref()),
            )),
            EngineRequest::TurnEnded { session_id } => Ok(EngineResponse::TurnEnded(
                self.operator.turn_ended(&session_id),
            )),
            }
        };
        match &result {
            Ok(EngineResponse::Snapshot(snapshot)) => {
                span.count("applications", snapshot.applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Applications(applications)) => {
                span.count("applications", applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Permissions(_)) => span.finish(Outcome::Success, None),
            Ok(EngineResponse::OperatorStatus(_) | EngineResponse::TurnEnded(_)) => {
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Observe(observation)) => {
                span.count("elements", observation.elements.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Capture(capture)) => {
                span.count("pngBytes", capture.png.len() as u64);
                span.count(
                    "pixels",
                    u64::from(capture.pixel_width) * u64::from(capture.pixel_height),
                );
                span.finish(Outcome::Success, None);
            }
            Ok(
                EngineResponse::Press(result)
                | EngineResponse::PressKey(result)
                | EngineResponse::AxAction(result)
                | EngineResponse::SetValue(result)
                | EngineResponse::SelectText(result)
                | EngineResponse::InsertText(result),
            ) => {
                span.count(
                    "successorElements",
                    result
                        .elements
                        .as_ref()
                        .map_or(0, |elements| elements.len()) as u64,
                );
                span.finish(Outcome::Success, None);
            }
            Err(EngineError::ProtectedTarget(_) | EngineError::WorkerTarget) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("protected_target_refused")),
            ),
            Err(EngineError::UserBlocked) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("user_blocked_refused")),
            ),
            Err(
                EngineError::StaleObservation
                | EngineError::ElementNotObserved
                | EngineError::ElementChanged
                | EngineError::ElementIdentityUnavailable
                | EngineError::ElementDisabled
                | EngineError::ActionUnsupported(_)
                | EngineError::ActionPreparation(_)
                | EngineError::InvalidInput(_)
                | EngineError::SecureField
                | EngineError::ValueTargetUnsupported
                | EngineError::TextNotFound
                | EngineError::AmbiguousText
                | EngineError::NoFocusedElement
                | EngineError::UnsupportedKey(_)
                | EngineError::InterventionMonitorUnavailable
                | EngineError::UserInteractionActive(_)
                | EngineError::UserInterventionRequiresObservation,
            ) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("native_action_refused")),
            ),
            Err(EngineError::AccessibilityActionOutcomeUnknown(_)) => span.finish(
                Outcome::Unknown,
                Some(SafeLabel::from_static("native_action_outcome_unknown")),
            ),
            Err(EngineError::InputInterrupted | EngineError::AppTerminatedDuringInput) => span
                .finish(
                    Outcome::Unknown,
                    Some(SafeLabel::from_static("physical_input_outcome_unknown")),
                ),
            Err(EngineError::CancelledBeforeDispatch) => span.finish(
                Outcome::Cancelled,
                Some(SafeLabel::from_static("engine_request_cancelled")),
            ),
            Err(EngineError::TimeoutBeforeDispatch) => span.finish(
                Outcome::Timeout,
                Some(SafeLabel::from_static("engine_request_timeout")),
            ),
            Err(EngineError::CancelledAfterDispatch | EngineError::TimeoutAfterDispatch) => span
                .finish(
                    Outcome::Unknown,
                    Some(SafeLabel::from_static("physical_input_outcome_unknown")),
                ),
            Err(EngineError::EventCreation) => span.finish(
                Outcome::Error,
                Some(SafeLabel::from_static("native_event_creation_failed")),
            ),
            Err(_) => span.finish(
                Outcome::Error,
                Some(SafeLabel::from_static("native_engine_failed")),
            ),
        }
        result
    }
}
