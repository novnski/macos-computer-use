#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method")]
pub enum EngineRequest {
    Snapshot,
    Permissions,
    Applications,
    Observe(ObserveOptions),
    Blockers(BlockerOptions),
    Capture(CaptureOptions),
    Press(PressOptions),
    PressKey(PressKeyOptions),
    Click(ClickOptions),
    MovePointer(MovePointerOptions),
    Scroll(ScrollOptions),
    Drag(DragOptions),
    AxAction(AxActionOptions),
    SetValue(SetValueOptions),
    SelectText(SelectTextOptions),
    InsertText(InsertTextOptions),
    TypeText(TypeTextOptions),
    Wait(WaitOptions),
    Batch(SequenceOptions),
    Workflow(SequenceOptions),
    OperatorStatus {
        session_id: String,
        target_key: Option<String>,
    },
    TurnEnded {
        session_id: String,
    },
    AuthorizeForeground {
        session_id: String,
        operation: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method", content = "data")]
pub enum EngineResponse {
    Snapshot(EngineSnapshot),
    Permissions(Permissions),
    Applications(ApplicationSnapshot),
    Observe(Observation),
    Blockers(BlockerSnapshot),
    Capture(ScreenCapture),
    Press(ActionResult),
    PressKey(ActionResult),
    Click(ActionResult),
    MovePointer(ActionResult),
    Scroll(ActionResult),
    Drag(ActionResult),
    AxAction(ActionResult),
    SetValue(ActionResult),
    SelectText(ActionResult),
    InsertText(ActionResult),
    TypeText(ActionResult),
    Wait(WaitResult),
    Batch(SequenceResult),
    Workflow(SequenceResult),
    OperatorStatus(OperatorStatus),
    TurnEnded(OperatorStatus),
    ForegroundAuthorization(ForegroundPolicyStatus),
}
