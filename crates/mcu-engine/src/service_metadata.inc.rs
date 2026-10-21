fn engine_operation(request: &EngineRequest) -> &'static str {
    match request {
        EngineRequest::Snapshot => "engine.snapshot",
        EngineRequest::Permissions => "engine.permissions",
        EngineRequest::Applications => "engine.applications",
        EngineRequest::Observe(_) => "engine.observe",
        EngineRequest::Blockers(_) => "engine.blockers",
        EngineRequest::Capture(_) => "engine.capture",
        EngineRequest::Press(_) => "engine.press",
        EngineRequest::PressKey(_) => "engine.press_key",
        EngineRequest::Click(_) => "engine.click",
        EngineRequest::MovePointer(_) => "engine.move_pointer",
        EngineRequest::Scroll(_) => "engine.scroll",
        EngineRequest::Drag(_) => "engine.drag",
        EngineRequest::AxAction(_) => "engine.ax_action",
        EngineRequest::SetValue(_) => "engine.set_value",
        EngineRequest::SelectText(_) => "engine.select_text",
        EngineRequest::InsertText(_) => "engine.insert_text",
        EngineRequest::TypeText(_) => "engine.type_text",
        EngineRequest::OperatorStatus { .. } => "engine.operator_status",
        EngineRequest::TurnEnded { .. } => "engine.turn_ended",
        EngineRequest::AuthorizeForeground { .. } => "engine.authorize_foreground",
    }
}
