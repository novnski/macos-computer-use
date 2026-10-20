impl MigrationServer {
    async fn press_key_tool(
        &self,
        observation_id: Option<String>,
        app: Option<String>,
        key: String,
        duration_ms: Option<u64>,
        foreground: Option<RustForegroundRoute>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_press_key"),
            trace.clone(),
        );
        let result = self
            .cancellable_engine_call(
                EngineRequest::PressKey(PressKeyOptions {
                    observation_id,
                    target: app.map(app_target),
                    key,
                    duration_ms: duration_ms.unwrap_or(0),
                    delivery: match foreground {
                        Some(RustForegroundRoute::Lease) => KeyDelivery::ForegroundLease,
                        None => KeyDelivery::Background,
                    },
                }),
                trace.child(),
                cancellation,
            )
            .await
            .and_then(|response| match response {
                EngineResponse::PressKey(result) => Ok(result),
                _ => Err(EngineError::Transport(
                    "press-key request returned a mismatched response".to_string(),
                )),
            });
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust key result is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_press_key_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_press_key_failed: {error}"
                ))])
            }
        }
    }
}
