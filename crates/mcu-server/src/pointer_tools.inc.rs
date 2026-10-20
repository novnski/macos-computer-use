impl MigrationServer {
    async fn click_tool(
        &self,
        options: ClickOptions,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_click"), trace.clone());
        let result = self
            .cancellable_engine_call(EngineRequest::Click(options), trace.child(), cancellation)
            .await
            .and_then(|response| match response {
                EngineResponse::Click(result) => Ok(result),
                _ => Err(EngineError::Transport(
                    "click request returned a mismatched response".to_string(),
                )),
            });
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust click result is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_click_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_click_failed: {error}"
                ))])
            }
        }
    }

    async fn move_pointer_tool(
        &self,
        options: MovePointerOptions,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_move_pointer"),
            trace.clone(),
        );
        let result = self
            .cancellable_engine_call(
                EngineRequest::MovePointer(options),
                trace.child(),
                cancellation,
            )
            .await
            .and_then(|response| match response {
                EngineResponse::MovePointer(result) => Ok(result),
                _ => Err(EngineError::Transport(
                    "move-pointer request returned a mismatched response".to_string(),
                )),
            });
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result)
                        .expect("Rust pointer-move result is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_move_pointer_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_move_pointer_failed: {error}"
                ))])
            }
        }
    }

    async fn scroll_tool(
        &self,
        options: ScrollOptions,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_scroll"), trace.clone());
        let result = self
            .cancellable_engine_call(EngineRequest::Scroll(options), trace.child(), cancellation)
            .await
            .and_then(|response| match response {
                EngineResponse::Scroll(result) => Ok(result),
                _ => Err(EngineError::Transport(
                    "scroll request returned a mismatched response".to_string(),
                )),
            });
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust scroll result is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_scroll_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_scroll_failed: {error}"
                ))])
            }
        }
    }

    async fn drag_tool(
        &self,
        options: DragOptions,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_drag"), trace.clone());
        let result = self
            .cancellable_engine_call(EngineRequest::Drag(options), trace.child(), cancellation)
            .await
            .and_then(|response| match response {
                EngineResponse::Drag(result) => Ok(result),
                _ => Err(EngineError::Transport(
                    "drag request returned a mismatched response".to_string(),
                )),
            });
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust drag result is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_drag_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_drag_failed: {error}"
                ))])
            }
        }
    }
}
