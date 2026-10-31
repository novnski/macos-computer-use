include!("service_entrypoints.inc.rs");

impl EngineService for LocalEngine {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        let _capture_request=self.capture_admission.enter()?;
        if matches!(&request,EngineRequest::SessionDisconnected){self.presentation.stop(Some(control.session_id()),None);}
        if let EngineRequest::TurnEnded{session_id}=&request{self.presentation.stop(Some(session_id),None);}
        self.perception_lifecycle(&request, &control);
        let activity=self.presentation_begin(&request,&control);
        let operation = engine_operation(&request);
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace.clone());
        let result = control.check_before_dispatch().and_then(|()| {
            let _action_lock = if is_native_mutation(&request)
                && !matches!(&request, EngineRequest::Structured(_) | EngineRequest::DesktopAction(_) | EngineRequest::AgentDesk(_))
            {
                let started = Instant::now();
                let acquired = action_lock::ActionLock::acquire_controlled(&control);
                span.count(
                    "inputWaitMs",
                    started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,
                );
                Some(acquired?)
            } else {
                None
            };
            self.presentation_acting(activity.as_deref());
            match request {
                EngineRequest::WorkerPermissions{recheck_screen_capture}=>self.guarded_worker_permissions(recheck_screen_capture,&control).map(EngineResponse::WorkerPermissions),
                EngineRequest::CaptureProbe=>self.guarded_capture_probe(&control).map(EngineResponse::CaptureProbe),
                EngineRequest::DesktopRead(options)=>self.desktop.read(options,&control).map(EngineResponse::DesktopRead),
                EngineRequest::DesktopAction(options)=>self.desktop.action(options,&control).map(EngineResponse::DesktopAction),
                EngineRequest::AgentDesk(options)=>self.desktop.desk(options,&control).map(EngineResponse::AgentDesk),
                EngineRequest::Clipboard(options)=>self.clipboard_request(options,&control).map(EngineResponse::Clipboard),
                EngineRequest::CompatibilityWait(options)=>self.compatibility_wait(options,&control).map(EngineResponse::CompatibilityWait),
                EngineRequest::CompatibilityAction(options)=>self.compatibility_action(options,&control).map(EngineResponse::CompatibilityAction),
                EngineRequest::Structured(options) => {
                    structured::handle(self, options, &control).map(EngineResponse::Structured)
                }
                EngineRequest::BrowserClipboard {
                    browser_pid,
                    text,
                    authority,
                } => self
                    .browser_clipboard(browser_pid, text, &authority, &control)
                    .map(|text| EngineResponse::BrowserClipboard { text }),
                EngineRequest::Activity { limit } => Ok(EngineResponse::Activity(
                    self.activity_snapshot()
                        .into_iter()
                        .filter(|row| row.session == control.session_id())
                        .rev()
                        .take(limit.min(200))
                        .map(|mut row| {
                            row.target = None;
                            row.window_bounds = None;
                            row
                        })
                        .collect(),
                )),
                EngineRequest::BrowserActivity {
                    browser_pid,
                    operation,
                    delivery,
                } => self
                    .record_browser_activity(browser_pid, operation, delivery, control.session_id())
                    .map(|()| EngineResponse::BrowserActivity),
                EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
                EngineRequest::Permissions => Ok(EngineResponse::Permissions(
                    native::permissions_with_confirmation(),
                )),
                EngineRequest::Applications => {
                    native::applications().map(EngineResponse::Applications)
                }
                EngineRequest::BrowserPolicy { browser_pid } => self
                    .browser_policy(browser_pid, &control)
                    .map(EngineResponse::BrowserPolicy),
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
                EngineRequest::Perceive(options) => self.guarded_perceive(options, &control).map(EngineResponse::Perception),
                EngineRequest::PerceiveDisplay {capture,image}=>self.guarded_perceive_display(capture,image,&control).map(EngineResponse::Image),
                EngineRequest::Zoom(options) => self.guarded_zoom(options, &control).map(EngineResponse::Image),
                EngineRequest::Capture(options) => self
                    .guarded_capture(options, &control)
                    .map(EngineResponse::Capture),
                EngineRequest::CaptureDisplay(options) => self
                    .guarded_display_capture(options, &control)
                    .map(EngineResponse::CaptureDisplay),
                EngineRequest::RecordingList=>Ok(EngineResponse::Recordings(self.recordings.list(&control))),
                EngineRequest::RecordingStopAll=>self.recordings.stop_all(&control).map(EngineResponse::Recordings),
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
                    self.desktop.release_session(control.session_id())?;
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
                    self.recordings.end_turn(&session_id);
                    self.desktop.release_session(&session_id)?;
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
        finish_engine_span(span,&self.telemetry,&trace,&result);
        self.presentation_finish(activity.as_deref(),&result);
        result
    }
}
