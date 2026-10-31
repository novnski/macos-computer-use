include!("service_entrypoints.inc.rs");

impl EngineService for LocalEngine {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        if matches!(&request,EngineRequest::SessionDisconnected){self.presentation.stop(Some(control.session_id()),None);}
        if let EngineRequest::TurnEnded{session_id}=&request{self.presentation.stop(Some(session_id),None);}
        let activity=self.presentation_begin(&request,&control);
        let operation = engine_operation(&request);
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace.clone());
        let result = control.check_before_dispatch().and_then(|()| {
            let _action_lock = if is_native_mutation(&request) {
                let started = Instant::now();
                let acquired = action_lock::ActionLock::acquire_controlled(&control);
                span.count("inputWaitMs", started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
                Some(acquired?)
            } else {
                None
            };
            self.presentation_acting(activity.as_deref());
            match request {
                EngineRequest::KeepAwake{display}=>self.keep_awake_request(control.session_id(),display).map(EngineResponse::KeepAwake),
                EngineRequest::BrowserClipboard{browser_pid,text,authority}=>self.browser_clipboard(browser_pid,text,&authority,&control).map(|text|EngineResponse::BrowserClipboard{text}),
                EngineRequest::Activity{limit}=>Ok(EngineResponse::Activity(self.session_activity(control.session_id(),limit))),
                EngineRequest::BrowserActivity{browser_pid,operation,delivery}=>self.record_browser_activity(browser_pid,operation,delivery,control.session_id()).map(|()|EngineResponse::BrowserActivity),
                EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
                EngineRequest::Permissions => {
                    Ok(EngineResponse::Permissions(
                        native::permissions_with_confirmation(),
                    ))
                }
                EngineRequest::Applications => {
                    native::applications().map(EngineResponse::Applications)
                }
                EngineRequest::BrowserPolicy { browser_pid } => self.browser_policy(browser_pid, &control).map(EngineResponse::BrowserPolicy),
                EngineRequest::SystemRead(options) => self
                    .system_read(options, &control)
                    .map(EngineResponse::SystemRead),
                EngineRequest::SystemAction(options) => self
                    .system_action(options, &control)
                    .map(EngineResponse::SystemAction),
                EngineRequest::Observe(options) => self
                    .guarded_observe(options, &control)
                    .map(EngineResponse::Observe),
                EngineRequest::Blockers(options) => self
                    .guarded_blockers(options, &control)
                    .map(EngineResponse::Blockers),
                EngineRequest::Capture(options) => self
                    .guarded_capture(options, &control)
                    .map(EngineResponse::Capture),
                EngineRequest::CaptureDisplay(options) => self
                    .guarded_display_capture(options, &control)
                    .map(EngineResponse::CaptureDisplay),
                EngineRequest::RecordingStart(options) => {
                    recording::start(self, options, &control).map(EngineResponse::Recording)
                }
                EngineRequest::RecordingStatus { recording_id } => self
                    .recordings
                    .status(recording_id.as_deref(), &control)
                    .map(EngineResponse::Recording),
                EngineRequest::RecordingStop { recording_id } => self
                    .recordings
                    .stop(&recording_id, &control)
                    .map(EngineResponse::Recording),
                EngineRequest::SessionDisconnected => {
                    self.recordings.disconnect(control.session_id());
                    Ok(EngineResponse::SessionDisconnected)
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
                EngineRequest::MenuList(options) => self
                    .menu_list_request(options, &control)
                    .map(EngineResponse::MenuList),
                EngineRequest::MenuInvoke(options) => self
                    .menu_invoke_request(options, &control)
                    .map(EngineResponse::MenuInvoke),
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
                EngineRequest::Wait(options) => self
                    .wait_for_condition(options, &control)
                    .map(EngineResponse::Wait),
                EngineRequest::Batch(options) => self
                    .run_sequence(options, &control)
                    .map(EngineResponse::Batch),
                EngineRequest::Workflow(options) => self
                    .run_sequence(options, &control)
                    .map(EngineResponse::Workflow),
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
        });
        match &result {
            Ok(EngineResponse::BrowserClipboard{..})=>span.finish(Outcome::Success,None),
            Ok(EngineResponse::Activity(_)|EngineResponse::BrowserActivity)=>span.finish(Outcome::Success,None),
            Ok(EngineResponse::Snapshot(snapshot)) => {
                span.count("applications", snapshot.applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Applications(applications)) => {
                span.count("applications", applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Permissions(_)) => span.finish(Outcome::Success, None),
            Ok(EngineResponse::BrowserPolicy(policy)) => {
                span.count("siteRules",policy.blocked_sites.len() as u64);
                span.finish(Outcome::Success,None);
            }
            Ok(EngineResponse::MenuList(listing)) => finish_menu_listing_span(span, listing),
            Ok(EngineResponse::SystemRead(snapshot)) => {
                span.count("windows", snapshot.windows.len() as u64);
                span.count("displays", snapshot.displays.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::SystemAction(result)) => {
                span.count("confirmed", u64::from(result.confirmed));
                span.finish(if result.confirmed { Outcome::Success } else { Outcome::Unknown }, None);
            }
            Ok(
                EngineResponse::OperatorStatus(_)
                | EngineResponse::TurnEnded(_)
                | EngineResponse::ForegroundAuthorization(_),
            ) => {
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Recording(_) | EngineResponse::SessionDisconnected) => span.finish(Outcome::Success, None),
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
            Ok(EngineResponse::Wait(result)) => {
                span.count("checks", u64::from(result.checks));
                span.finish(
                    if result.met {
                        Outcome::Success
                    } else {
                        Outcome::Timeout
                    },
                    None,
                );
            }
            Ok(EngineResponse::Batch(result) | EngineResponse::Workflow(result)) => {
                span.count("steps", result.steps.len() as u64);
                span.finish(
                    match result.status {
                        SequenceStatus::Completed => Outcome::Success,
                        SequenceStatus::Uncertain => Outcome::Unknown,
                        SequenceStatus::Cancelled => Outcome::Cancelled,
                        SequenceStatus::TimedOut => Outcome::Timeout,
                        SequenceStatus::Diverged | SequenceStatus::Interrupted => Outcome::Refused,
                    },
                    None,
                );
            }
            Ok(EngineResponse::Capture(capture)) => {
                span.count("pngBytes", capture.png.len() as u64);
                span.count(
                    "pixels",
                    u64::from(capture.pixel_width) * u64::from(capture.pixel_height),
                );
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::CaptureDisplay(capture)) => {
                span.count("pngBytes", capture.png.len() as u64);
                span.count("pixels", u64::from(capture.pixel_width) * u64::from(capture.pixel_height));
                span.count("windows", capture.windows.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(
                EngineResponse::Press(result)
                | EngineResponse::PressKey(result)
                | EngineResponse::MenuInvoke(result)
                | EngineResponse::Click(result)
                | EngineResponse::MovePointer(result)
                | EngineResponse::Scroll(result)
                | EngineResponse::Drag(result)
                | EngineResponse::AxAction(result)
                | EngineResponse::SetValue(result)
                | EngineResponse::SelectText(result)
                | EngineResponse::InsertText(result)
                | EngineResponse::TypeText(result),
            ) => finish_action_span(span, &self.telemetry, &trace, result),
            Err(EngineError::ProtectedTarget(_) | EngineError::WorkerTarget) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("protected_target_refused")),
            ),
            Err(EngineError::UserBlocked) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("user_blocked_refused")),
            ),
            Err(
                EngineError::ActionBusy
                | EngineError::ActionLockUnavailable(_)
                | EngineError::InvalidStep(_)
                | EngineError::StaleObservation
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
                | EngineError::MenuItemNotFound
                | EngineError::AmbiguousMenuItem
                | EngineError::MenuItemNotCommand
                | EngineError::MenuItemProtected
                | EngineError::PointerFrameUnavailable
                | EngineError::PointerWindowUnavailable
                | EngineError::PointerOutsideWindow
                | EngineError::WindowRoutingUnavailable
                | EngineError::SkyLightUnavailable
                | EngineError::PointerPositionUnavailable
                | EngineError::InterventionMonitorUnavailable
                | EngineError::SubstitutionGuardFailed | EngineError::SubstitutionGuardTimeout
                | EngineError::SubstitutionJournalFailed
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
            Err(EngineError::AccessibilityActionOutcomeUnknown(_) | EngineError::TypeTextOutcomeUnknown | EngineError::SubstitutionRestoreUnconfirmed) => span.finish(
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
            Err(error) => span.finish(
                error.outcome(),
                Some(SafeLabel::from_static("native_engine_failed")),
            ),
        }
        self.presentation_finish(activity.as_deref(),&result);
        result
    }
}
