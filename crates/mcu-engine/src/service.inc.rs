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

impl EngineService for LocalEngine {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        let operation = engine_operation(&request);
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace.clone());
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
            EngineRequest::Blockers(options) => self
                .guarded_blockers(options, &control)
                .map(EngineResponse::Blockers),
            EngineRequest::Capture(options) => {
                self.guarded_capture(options, &control)
                    .map(EngineResponse::Capture)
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
                .press_key_request(options, &control)
                .map(EngineResponse::PressKey),
            EngineRequest::Click(options) => self
                .observed_click(options, &control)
                .map(EngineResponse::Click),
            EngineRequest::MovePointer(options) => self
                .observed_move_pointer(options, &control)
                .map(EngineResponse::MovePointer),
            EngineRequest::Scroll(options) => self
                .observed_scroll(options, &control)
                .map(EngineResponse::Scroll),
            EngineRequest::Drag(options) => self
                .observed_drag(options, &control)
                .map(EngineResponse::Drag),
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
            EngineRequest::TypeText(options) => self
                .observed_type_text(&options, &control)
                .map(EngineResponse::TypeText),
            EngineRequest::OperatorStatus {
                session_id,
                target_key,
            } => {
                let mut status = self.operator.status(&session_id, target_key.as_deref());
                status.focus_guard = Some(self.focus_guard.status(&session_id));
                status.foreground_policy = Some(self.foreground_policy.status());
                Ok(EngineResponse::OperatorStatus(status))
            }
            EngineRequest::TurnEnded { session_id } => {
                self.focus_guard.release_session(&session_id);
                self.distractions.forget(&session_id);
                let mut status = self.operator.turn_ended(&session_id);
                status.focus_guard = Some(self.focus_guard.status(&session_id));
                status.foreground_policy = Some(self.foreground_policy.status());
                Ok(EngineResponse::TurnEnded(status))
            }
            EngineRequest::AuthorizeForeground {
                session_id,
                operation,
            } => {
                self.operator.require_allowed(&session_id, None)?;
                self.foreground_policy
                    .authorize(&operation)
                    .map(EngineResponse::ForegroundAuthorization)
            }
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
            Ok(
                EngineResponse::OperatorStatus(_)
                | EngineResponse::TurnEnded(_)
                | EngineResponse::ForegroundAuthorization(_),
            ) => {
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Observe(observation)) => {
                span.count("elements", observation.elements.len() as u64);
                if let Some(scan) = observation.blocker_scan {
                    span.count("blockerWindowRows", scan.window_rows as u64);
                    span.count("blockerEligibleRows", scan.eligible_rows as u64);
                    span.count("protectedProcesses", scan.protected_processes as u64);
                    span.count("foreignProcesses", scan.foreign_processes as u64);
                    span.count("foreignModalBlockers", scan.foreign_modal_blockers as u64);
                    span.count("settingsProcesses", scan.settings_processes as u64);
                    span.count("settingsSheets", scan.settings_sheets as u64);
                    span.count(
                        "settingsFilePanelsSkipped",
                        scan.settings_file_panels_skipped as u64,
                    );
                    span.count("blockerTimedOutReads", u64::from(scan.timed_out_reads));
                    span.count("blockers", scan.blockers as u64);
                }
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Blockers(snapshot)) => {
                let blockers = snapshot
                    .observation
                    .as_ref()
                    .map_or(snapshot.blockers.len(), |value| value.native_blockers.len());
                span.count("blockers", blockers as u64);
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
                | EngineResponse::Click(result)
                | EngineResponse::MovePointer(result)
                | EngineResponse::Scroll(result)
                | EngineResponse::Drag(result)
                | EngineResponse::AxAction(result)
                | EngineResponse::SetValue(result)
                | EngineResponse::SelectText(result)
                | EngineResponse::InsertText(result)
                | EngineResponse::TypeText(result),
            ) => {
                record_successor_telemetry(&self.telemetry, &trace, result);
                span.count(
                    "successorElements",
                    result
                        .elements
                        .as_ref()
                        .map_or(0, |elements| elements.len()) as u64,
                );
                if result.typing.as_ref().is_some_and(|typing| !typing.verified) {
                    span.finish(
                        Outcome::Unknown,
                        Some(SafeLabel::from_static("text_readback_unconfirmed")),
                    );
                } else {
                    span.finish(Outcome::Success, None);
                }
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
                | EngineError::WouldReplaceContent
                | EngineError::ReplaceUnsupported
                | EngineError::TextRouteUnavailable
                | EngineError::TextKeysRequireForeground
                | EngineError::UnsupportedTextCharacter
                | EngineError::InvalidTextRange
                | EngineError::TextNotFound
                | EngineError::AmbiguousText
                | EngineError::NoFocusedElement
                | EngineError::UnsupportedKey(_)
                | EngineError::MenuBarUnavailable
                | EngineError::MenuShortcutNotFound(_)
                | EngineError::MenuItemDisabled(_)
                | EngineError::MenuSearchIncomplete
                | EngineError::MenuChanged
                | EngineError::PointerFrameUnavailable
                | EngineError::PointerWindowUnavailable
                | EngineError::PointerOutsideWindow
                | EngineError::WindowRoutingUnavailable
                | EngineError::SkyLightUnavailable
                | EngineError::PointerPositionUnavailable
                | EngineError::InterventionMonitorUnavailable
                | EngineError::UserInteractionActive(_)
                | EngineError::UserInterventionRequiresObservation
                | EngineError::OperatorPaused
                | EngineError::AppStoppedByUser
                | EngineError::ForegroundBlocked(_)
                | EngineError::ForegroundActivationFailed,
            ) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("native_action_refused")),
            ),
            Err(EngineError::AccessibilityActionOutcomeUnknown(_) | EngineError::TypeTextOutcomeUnknown) => span.finish(
                Outcome::Unknown,
                Some(SafeLabel::from_static("native_action_outcome_unknown")),
            ),
            Err(
                EngineError::InputInterrupted
                | EngineError::AppTerminatedDuringInput
                | EngineError::PhysicalInputInterrupted(_)
                | EngineError::PointerWarpFailed(_)
                | EngineError::ForegroundPointerPreparation(_)
                | EngineError::ForegroundChanged
                | EngineError::ForegroundLeaseInterrupted(_),
            ) => span.finish(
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
            Err(
                EngineError::SuccessorInterrupted(_)
                | EngineError::CancelledAfterDispatch
                | EngineError::TimeoutAfterDispatch,
            ) => span.finish(
                Outcome::Unknown,
                Some(SafeLabel::from_static("dispatched_action_outcome_unknown")),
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
