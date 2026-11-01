fn cancellation_can_mutate(request: &EngineRequest) -> bool {
    // Treat future operations conservatively; only these known reads cannot dispatch mutations.
    !matches!(
        request,
        EngineRequest::Snapshot
            | EngineRequest::Permissions
            | EngineRequest::Applications
            | EngineRequest::ApplicationInventory { .. }
            | EngineRequest::BrowserPolicy { .. }
            | EngineRequest::SystemRead(_)
            | EngineRequest::Observe(_)
            | EngineRequest::Blockers(_)
            | EngineRequest::Capture(_)
            | EngineRequest::CaptureDisplay(_)
            | EngineRequest::MenuList(_)
            | EngineRequest::Wait(_)
            | EngineRequest::OperatorStatus { .. }
    )
}

async fn cancelled_local_engine_call(
    task: &mut tokio::task::JoinHandle<Result<EngineResponse, EngineError>>,
    claimed: &std::sync::atomic::AtomicBool,
    mutating: bool,
    telemetry: &Telemetry,
    trace: &TraceContext,
    read_timeout_message: &'static str,
) -> Result<EngineResponse, EngineError> {
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .map_err(|_| {
            // Atomically retire a still-queued task. Its closure must claim the same flag
            // before entering the engine, so it cannot dispatch after this known refusal.
            let (code, outcome, error) = if !claimed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                ("cancelled", "cancelled", EngineError::CancelledBeforeDispatch)
            } else if mutating {
                ("engine_cancellation_outcome_unknown", "unknown", EngineError::Remote {
                    code: "engine_cancellation_outcome_unknown".into(),
                    message: "cancelled mutation did not settle; delivery is unknown; observe before deciding what happened and do not replay".into(),
                    outcome: Outcome::Unknown,
                })
            } else {
                ("engine_transport_failed", "error", EngineError::Transport(read_timeout_message.into()))
            };
            telemetry.event(Level::Warn, "engine_cancellation_wait_expired", Some(trace))
                .label("errorCode", SafeLabel::from_static(code))
                .label("outcome", SafeLabel::from_static(outcome)).emit();
            error
        })
        .and_then(join_engine)
}
