fn engine_operation(request: &EngineRequest) -> &'static str {
    match request {
        EngineRequest::Health => "engine.health",
        EngineRequest::CaptureArtifact(_) => "engine.capture_artifact",
        EngineRequest::Diagnostic(_) => "engine.diagnostic",
        EngineRequest::Feedback => "engine.feedback",
        EngineRequest::ActivityControl{..}=>"engine.activity_control",
        EngineRequest::RequestPermissions => "engine.request_permissions",
        EngineRequest::Consent { .. } => "engine.consent",
        EngineRequest::KeepAwake { .. } => "engine.keep_awake",
        EngineRequest::Lifecycle(_) => "engine.lifecycle",
        EngineRequest::SessionConnected => "engine.session_connected",
        EngineRequest::ObservationPublished { .. } => "engine.observation_published",
        EngineRequest::ObservationAbandon { .. } => "engine.observation_abandon",
        EngineRequest::SystemAuthorityRevoke { .. } => "engine.system_authority_revoke",
        EngineRequest::SessionResource(_) => "engine.session_resource",
        EngineRequest::FocusGuard(_) => "engine.focus_guard",
        EngineRequest::SecondaryAction(_) => "engine.secondary_action",
        EngineRequest::ScrollTo(_) => "engine.scroll_to",
        EngineRequest::ContextMenu(_) => "engine.context_menu",
        EngineRequest::ActionContract(options) => engine_operation(&options.request),
        EngineRequest::StartApp(_) => "engine.start_app",
        EngineRequest::PlacementStatus => "engine.placement_status",
        EngineRequest::QuitApp(_) => "engine.quit_app",
        EngineRequest::ObservationMenu { .. } => "engine.menu_invoke",
        EngineRequest::DesktopRead(_) => "engine.desktop_read",
        EngineRequest::DesktopAction(_) => "engine.desktop_action",
        EngineRequest::AgentDesk(_) => "engine.agent_desk",
        EngineRequest::Clipboard(_) => "engine.clipboard",
        EngineRequest::CompatibilityWait(_) => "engine.compatibility_wait",
        EngineRequest::CompatibilityAction(_) => "engine.compatibility_action",
        EngineRequest::Structured(options) => match options.action.as_str() {
            "script_run" => "engine.script_run",
            "shortcut_run" => "engine.shortcut_run",
            "shortcuts" => "engine.shortcuts",
            "app_actions" => "engine.app_actions",
            _ => "engine.structured_cancel",
        },
        EngineRequest::Activity { .. } => "engine.activity",
        EngineRequest::BrowserActivity { .. } => "engine.browser_activity",
        EngineRequest::BrowserClipboard { .. } => "engine.browser_clipboard",
        EngineRequest::Snapshot => "engine.snapshot",
        EngineRequest::WorkerPermissions { .. } => "engine.worker_permissions",
        EngineRequest::CaptureProbe => "engine.capture_probe",
        EngineRequest::Permissions => "engine.permissions",
        EngineRequest::Applications => "engine.applications",
        EngineRequest::ApplicationInventory { .. } => "engine.application_inventory",
        EngineRequest::BrowserPolicy { .. } => "engine.browser_policy",
        EngineRequest::SystemRead(_) => "engine.system_read",
        EngineRequest::SystemAction(_) => "engine.system_action",
        EngineRequest::Observe(_) => "engine.observe",
        EngineRequest::ObserveRefresh { .. } => "engine.observe_refresh",
        EngineRequest::Blockers(_) => "engine.blockers",
        EngineRequest::Capture(_) => "engine.capture",
        EngineRequest::Perceive(_) => "engine.perceive",
        EngineRequest::Zoom(_) => "engine.zoom",
        EngineRequest::PerceiveDisplay { .. } => "engine.perceive_display",
        EngineRequest::CaptureDisplay(_) => "engine.capture_display",
        EngineRequest::RecordingList => "engine.recording_list",
        EngineRequest::RecordingStopAll => "engine.recording_stop_all",
        EngineRequest::RecordingStart(_) => "engine.recording_start",
        EngineRequest::RecordingStatus { .. } => "engine.recording_status",
        EngineRequest::RecordingStop { .. } => "engine.recording_stop",
        EngineRequest::SessionDisconnected => "engine.session_disconnected",
        EngineRequest::Press(_) => "engine.press",
        EngineRequest::PressKey(_) => "engine.press_key",
        EngineRequest::MenuList(_) => "engine.menu_list",
        EngineRequest::MenuInvoke(_) => "engine.menu_invoke",
        EngineRequest::Click(_) => "engine.click",
        EngineRequest::MovePointer(_) => "engine.move_pointer",
        EngineRequest::Scroll(_) => "engine.scroll",
        EngineRequest::Drag(_) => "engine.drag",
        EngineRequest::AxAction(_) => "engine.ax_action",
        EngineRequest::SetValue(_) => "engine.set_value",
        EngineRequest::SelectText(_) => "engine.select_text",
        EngineRequest::InsertText(_) => "engine.insert_text",
        EngineRequest::TypeText(_) => "engine.type_text",
        EngineRequest::Wait(_) => "engine.wait",
        EngineRequest::Batch(_) => "engine.batch",
        EngineRequest::Workflow(_) => "engine.workflow",
        EngineRequest::SavedWorkflow(_) => "engine.saved_workflow",
        EngineRequest::NativeBatch(_) => "engine.native_batch",
        EngineRequest::Teach(_) => "engine.teach",
        EngineRequest::TeachControl(_) => "engine.teach_control",
        EngineRequest::DemonstrationControl(_) => "engine.demonstration_control",
        EngineRequest::OperatorStatus { .. } => "engine.operator_status",
        EngineRequest::TurnEnded { .. } => "engine.turn_ended",
        EngineRequest::AuthorizeForeground { .. } => "engine.authorize_foreground",
    }
}

fn is_native_mutation(request: &EngineRequest) -> bool {
    if let EngineRequest::ActionContract(options) = request {
        return is_native_mutation(&options.request);
    }
    matches!(
        request,
        EngineRequest::Diagnostic(Diagnostic::ObjcRaise { .. } | Diagnostic::MainQueueStall { .. })
    ) || matches!(request, EngineRequest::Structured(options) if matches!(options.action.as_str(), "script_run"|"shortcut_run"))
        || matches!(
            request,
            EngineRequest::KeepAwake { display: Some(_) }
                | EngineRequest::StartApp(_)
                | EngineRequest::QuitApp(_)
                | EngineRequest::ObservationMenu { .. }
                | EngineRequest::DesktopAction(_)
                | EngineRequest::AgentDesk(AgentDeskOptions {
                    action: AgentDeskAction::Enable
                        | AgentDeskAction::Move
                        | AgentDeskAction::AdoptLaunched
                        | AgentDeskAction::Release
                        | AgentDeskAction::Disable,
                    ..
                })
                | EngineRequest::Clipboard(ClipboardOptions {
                    operation: ClipboardOperation::Write { .. }
                        | ClipboardOperation::WriteText { .. },
                    ..
                })
                | EngineRequest::CompatibilityAction(_)
                | EngineRequest::BrowserClipboard { text: Some(_), .. }
                | EngineRequest::SecondaryAction(_)
                | EngineRequest::ScrollTo(_)
                | EngineRequest::ContextMenu(_)
                | EngineRequest::Press(_)
                | EngineRequest::PressKey(_)
                | EngineRequest::MenuInvoke(_)
                | EngineRequest::SystemAction(_)
                | EngineRequest::Click(_)
                | EngineRequest::MovePointer(_)
                | EngineRequest::Scroll(_)
                | EngineRequest::Drag(_)
                | EngineRequest::AxAction(_)
                | EngineRequest::SetValue(_)
                | EngineRequest::SelectText(_)
                | EngineRequest::InsertText(_)
                | EngineRequest::TypeText(_)
                | EngineRequest::Batch(_)
                | EngineRequest::Workflow(_)
                | EngineRequest::NativeBatch(_)
        )
}

#[cfg(target_os = "macos")]
fn policy_request_consumer(request: &EngineRequest) -> bool {
    is_native_mutation(request)
        || matches!(
            request,
            EngineRequest::Observe(_)
                | EngineRequest::ObservationPublished { .. }
                | EngineRequest::ObserveRefresh { .. }
                | EngineRequest::Perceive(_)
                | EngineRequest::Blockers(_)
                | EngineRequest::Capture(_)
                | EngineRequest::CaptureDisplay(_)
                | EngineRequest::PerceiveDisplay { .. }
                | EngineRequest::RecordingStart(_)
                | EngineRequest::BrowserPolicy { .. }
                | EngineRequest::SystemRead(_)
                | EngineRequest::Wait(_)
        )
}
