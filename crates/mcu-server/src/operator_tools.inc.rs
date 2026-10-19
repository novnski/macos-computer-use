impl MigrationServer {
    async fn operator_status_tool(
        &self,
        target_key: Option<String>,
        foreground_operation: Option<String>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_operator_status"),
            trace.clone(),
        );
        let result = if let Some(operation) = foreground_operation {
            self.cancellable_engine_typed(
                EngineRequest::AuthorizeForeground {
                    session_id: self.session_id.clone(),
                    operation: operation.chars().take(120).collect(),
                },
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::ForegroundAuthorization(value) => Some(value),
                    _ => None,
                },
                "foreground-authorization",
            )
            .await
            .and_then(|value| {
                serde_json::to_value(value)
                    .map_err(|error| EngineError::Transport(error.to_string()))
            })
        } else {
            let target_key = target_key.map(|value| value.chars().take(4_096).collect());
            self.cancellable_engine_typed(
                EngineRequest::OperatorStatus {
                    session_id: self.session_id.clone(),
                    target_key,
                },
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::OperatorStatus(value) => Some(value),
                    _ => None,
                },
                "operator-status",
            )
            .await
            .and_then(|value| {
                serde_json::to_value(value)
                    .map_err(|error| EngineError::Transport(error.to_string()))
            })
        };
        match result {
            Ok(status) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    status.to_string(),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_operator_status_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_operator_status_failed: {error}"
                ))])
            }
        }
    }

    async fn turn_ended_tool(
        &self,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_turn_ended"),
            trace.clone(),
        );
        let result = self
            .cancellable_engine_typed(
                EngineRequest::TurnEnded {
                    session_id: self.session_id.clone(),
                },
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::TurnEnded(value) => Some(value),
                    _ => None,
                },
                "turn-ended",
            )
            .await;
        match result {
            Ok(status) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&status).expect("turn-ended status is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_turn_ended_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_turn_ended_failed: {error}"
                ))])
            }
        }
    }
}
