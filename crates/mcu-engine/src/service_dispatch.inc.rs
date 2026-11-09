impl LocalEngine {
    fn dispatch_request(
        &self,
        request: EngineRequest,
        control: &RequestControl,
        launch_wait: Option<Uuid>,
    ) -> Result<EngineResponse, EngineError> {
        self.validate_element_only_request(&request, control)?;
        match request {
            EngineRequest::CaptureArtifact(_) => unreachable!("artifact operations handled before action admission"),
            EngineRequest::Health => Ok(EngineResponse::Health(self.worker_health())),
            EngineRequest::Diagnostic(operation) => self
                .diagnostic(operation, control)
                .map(EngineResponse::Diagnostic),
            request @ (EngineRequest::Feedback
            | EngineRequest::RequestPermissions
            | EngineRequest::Consent { .. }
            | EngineRequest::ActivityControl { .. }
            | EngineRequest::Activity { .. }
            | EngineRequest::KeepAwake { .. }
            | EngineRequest::BrowserActivity { .. }) => self.presentation_request(request, control),
            EngineRequest::Lifecycle(_) => unreachable!("lifecycle handled before admission"),
            EngineRequest::SessionConnected => {
                self.connect_owned_session(control)?;
                Ok(EngineResponse::SessionConnected)
            }
            EngineRequest::ObservationPublished { observation_id, capture_id } => {
                self.acknowledge_public_observation(&observation_id, capture_id.as_deref(), control)?;
                Ok(EngineResponse::ObservationPublished)
            }
            EngineRequest::ObservationAbandon { observation_ids } => {
                self.abandon_public_observations(&observation_ids, control)?;
                Ok(EngineResponse::ObservationAbandoned)
            }
            EngineRequest::SystemAuthorityRevoke { observation_id } => {
                self.revoke_system_authority(&observation_id, control);
                Ok(EngineResponse::SystemAuthorityRevoked)
            }
            EngineRequest::SessionResource(request) => self
                .handle_session_resource(request, control)
                .map(EngineResponse::SessionResource),
            EngineRequest::FocusGuard(options) => self
                .focus_guard_request(options, control)
                .map(EngineResponse::FocusGuard),
            EngineRequest::SecondaryAction(options) => self
                .secondary_action_request(options, control)
                .map(EngineResponse::SecondaryAction),
            EngineRequest::ScrollTo(options) => self
                .scroll_to_request(options, control)
                .map(EngineResponse::ScrollTo),
            EngineRequest::ContextMenu(options) => self
                .context_menu_request(options, control)
                .map(EngineResponse::ContextMenu),
            EngineRequest::PlacementStatus => Ok(EngineResponse::PlacementStatus(
                self.start_placement_status(control.session_id()),
            )),
            EngineRequest::ActionContract(options) => self
                .action_contract(options, control)
                .map(EngineResponse::ActionContract),
            EngineRequest::StartApp(options) => self
                .start_app(options, control, launch_wait)
                .map(EngineResponse::StartApp),
            EngineRequest::QuitApp(options) => {
                self.quit_app(options, control).map(EngineResponse::QuitApp)
            }
            EngineRequest::ObservationMenu {
                observation_id,
                path,
            } => self
                .observation_menu(observation_id, path, control)
                .map(EngineResponse::ObservationMenu),
            EngineRequest::WorkerPermissions {
                recheck_screen_capture,
            } => self
                .guarded_worker_permissions(recheck_screen_capture, control)
                .map(EngineResponse::WorkerPermissions),
            EngineRequest::CaptureProbe => self
                .guarded_capture_probe(control)
                .map(EngineResponse::CaptureProbe),
            EngineRequest::DesktopRead(options) => self
                .desktop
                .read_listing_own_item(options, self.own_status_item_frame(), control)
                .map(EngineResponse::DesktopRead),
            EngineRequest::DesktopAction(options) => self
                .desktop
                .action(options, control)
                .map(EngineResponse::DesktopAction),
            EngineRequest::AgentDesk(options) => self
                .desktop
                .desk(options, control)
                .map(EngineResponse::AgentDesk),
            EngineRequest::Clipboard(options) => self
                .clipboard_request(options, control)
                .map(EngineResponse::Clipboard),
            EngineRequest::CompatibilityWait(options) => self
                .compatibility_wait(options, control)
                .map(EngineResponse::CompatibilityWait),
            EngineRequest::CompatibilityAction(options) => self
                .compatibility_action(options, control)
                .map(EngineResponse::CompatibilityAction),
            EngineRequest::Structured(options) => {
                structured::handle(self, options, control).map(EngineResponse::Structured)
            }
            EngineRequest::BrowserClipboard {
                browser_pid,
                text,
                authority,
            } => self
                .browser_clipboard(browser_pid, text, &authority, control)
                .map(|text| EngineResponse::BrowserClipboard { text }),
            EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
            EngineRequest::Permissions => Ok(EngineResponse::Permissions(
                native::permissions_with_confirmation(),
            )),
            EngineRequest::Applications => native::applications().map(EngineResponse::Applications),
            EngineRequest::ApplicationInventory { probe: Some(_), rows: Some(_) } => Err(EngineError::InvalidInput(
                "application inventory probes return the raw inventory; omit rows".into(),
            )),
            EngineRequest::ApplicationInventory { probe, rows } => native::application_inventory(control, probe).map(|inventory| match rows {
                Some(rows) => EngineResponse::ApplicationRows(inventory.rows(rows)),
                None => EngineResponse::ApplicationInventory(inventory),
            }),
            EngineRequest::BrowserPolicy { browser_pid, isolated } => self
                .browser_policy(browser_pid, isolated, control)
                .map(EngineResponse::BrowserPolicy),
            EngineRequest::SystemRead(options) => self
                .system_read(options, control)
                .map(EngineResponse::SystemRead),
            EngineRequest::SystemAction(options) => self
                .system_action(options, control)
                .map(EngineResponse::SystemAction),
            // Only an explicit observation acknowledges user intervention for this session;
            // automatic refreshes and action successors never do.
            EngineRequest::Observe(options) => self
                .guarded_observe(options, control)
                .inspect(|observation| {
                    self.interventions
                        .acknowledge_session(control.session_id(), &observation.intervention)
                })
                .map(EngineResponse::Observe),
            EngineRequest::ObserveRefresh { options, observation_id } => self
                .guarded_refresh_observe(options, observation_id, control)
                .map(EngineResponse::Observe),
            EngineRequest::Blockers(options) => self
                .guarded_blockers(options, control)
                .map(EngineResponse::Blockers),
            EngineRequest::Perceive(options) => {
                let mut options = *options;
                let search = options.search.take();
                if let Some(query) = &search {
                    query.validate()?;
                    if options.include_screenshot
                        || options.text.is_some()
                        || options.marks.is_some()
                        || options.capture_authority
                        || options.allow_missing_screenshot
                    {
                        return Err(perception::error("invalid_input", "Search projection requires an AX-only observation"));
                    }
                }
                self.guarded_perceive(options, control)
                    .inspect(|result| {
                        self.interventions.acknowledge_session(control.session_id(), &result.observation.intervention)
                    })
                    .map(|mut result| {
                        if let Some(query) = &search {
                            result.search = Some(query.project(&mut result.observation.elements));
                        }
                        EngineResponse::Perception(Box::new(result))
                    })
            }
            EngineRequest::PerceiveDisplay { capture, image } => self
                .guarded_perceive_display(capture, image, control)
                .map(EngineResponse::Image),
            EngineRequest::Zoom(options) => self
                .guarded_zoom(options, control)
                .map(EngineResponse::Image),
            EngineRequest::Capture(options) => self
                .guarded_capture(options, control)
                .map(EngineResponse::Capture),
            EngineRequest::CaptureDisplay(options) => self
                .guarded_display_capture(options, control)
                .map(EngineResponse::CaptureDisplay),
            EngineRequest::RecordingList => {
                Ok(EngineResponse::Recordings(self.recordings.list(control)))
            }
            EngineRequest::RecordingStopAll => self
                .recordings
                .stop_all(control)
                .map(EngineResponse::Recordings),
            EngineRequest::RecordingStart(options) => {
                recording::start(self, options, control).map(EngineResponse::Recording)
            }
            EngineRequest::RecordingStatus { recording_id } => self
                .recordings
                .status(recording_id.as_deref(), control)
                .map(EngineResponse::Recording),
            EngineRequest::RecordingStop { recording_id } => self
                .recordings
                .stop(&recording_id, control)
                .map(EngineResponse::Recording),
            EngineRequest::SessionDisconnected => {
                self.disconnect_owned_session(control)?;
                Ok(EngineResponse::SessionDisconnected)
            }
            EngineRequest::Press(options) => self
                .observed_action(
                    &options.observation_id,
                    &options.element_id,
                    ObservedAction::Press,
                    control,
                )
                .map(EngineResponse::Press),
            EngineRequest::PressKey(options) => self
                .press_key_request(options, control)
                .map(EngineResponse::PressKey),
            EngineRequest::MenuList(options) => self
                .menu_list_request(options, control)
                .map(EngineResponse::MenuList),
            EngineRequest::MenuInvoke(options) => self
                .menu_invoke_request(options, control)
                .map(EngineResponse::MenuInvoke),
            EngineRequest::Click(options) => self
                .observed_click(options, control)
                .map(EngineResponse::Click),
            EngineRequest::MovePointer(options) => self
                .observed_move_pointer(options, control)
                .map(EngineResponse::MovePointer),
            EngineRequest::Scroll(options) => self
                .observed_scroll(options, control)
                .map(EngineResponse::Scroll),
            EngineRequest::Drag(options) => self
                .observed_drag(options, control)
                .map(EngineResponse::Drag),
            EngineRequest::AxAction(options) => self
                .observed_action(
                    &options.observation_id,
                    &options.element_id,
                    options.action,
                    control,
                )
                .map(EngineResponse::AxAction),
            EngineRequest::SetValue(options) => self
                .observed_set_value(
                    &options.observation_id,
                    &options.element_id,
                    &options.text,
                    control,
                )
                .map(EngineResponse::SetValue),
            EngineRequest::SelectText(options) => self
                .observed_select_text(&options, control)
                .map(EngineResponse::SelectText),
            EngineRequest::InsertText(options) => self
                .observed_insert_text(&options, control)
                .map(EngineResponse::InsertText),
            EngineRequest::TypeText(options) => self
                .observed_type_text(&options, control)
                .map(EngineResponse::TypeText),
            EngineRequest::Wait(options) => self
                .wait_for_condition(options, control)
                .map(EngineResponse::Wait),
            EngineRequest::Batch(options) => self
                .run_sequence(options, control)
                .map(EngineResponse::Batch),
            EngineRequest::Workflow(options) => self
                .run_sequence(options, control)
                .map(EngineResponse::Workflow),
            EngineRequest::SavedWorkflow(options) => self
                .saved_workflow(options, control)
                .map(EngineResponse::SavedWorkflow),
            EngineRequest::NativeBatch(options) => self
                .native_batch(options, control)
                .map(EngineResponse::NativeBatch),
            EngineRequest::Teach(options) => {
                self.run_teach(options, control).map(EngineResponse::Teach)
            }
            EngineRequest::TeachControl(options) => self
                .teach_control(options, control)
                .map(EngineResponse::TeachControl),
            EngineRequest::DemonstrationControl(options) => self
                .demonstration_control(options, control)
                .map(EngineResponse::DemonstrationControl),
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
                crate::end_turn_compatibility_waits(&session_id);
                self.workflow_disconnect(&session_id);
                self.stop_start_placements(&session_id);
                self.recordings.end_turn(&session_id);
                self.desktop.release_session(&session_id)?;
                self.settle_turn_input(&session_id, control)?;
                self.focus_guard.release_session(&session_id);
                self.distractions.forget(&session_id);
                self.interventions.release_session(&session_id);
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
    }
}
