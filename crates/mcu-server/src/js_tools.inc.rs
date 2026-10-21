#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustJsParams {
    /// JavaScript in this MCP connection's persistent, re-declarable scope.
    code: String,
    /// Cell deadline including queue time (1–300000 ms, default 30000).
    timeout_ms: Option<u64>,
}

fn js_error_outcome(code: &str) -> Outcome {
    match code {
        "cancelled" | "generation_invalidated" => Outcome::Cancelled,
        "timeout" => Outcome::Timeout,
        "invalid_input" | "queue_full" | "unsupported_api" | "background_work_refused" => {
            Outcome::Refused
        }
        _ => Outcome::Error,
    }
}

#[tool_router(router = js_tool_router)]
impl MigrationServer {
    #[tool(
        name = "mcu_rust_js",
        description = "Evaluate JavaScript in one persistent Rust-owned QuickJS session. Top-level bindings are re-declarable; await, timers, console and nodeRepl.write are supported. Deadline or cancellation resets the runtime and discards queued cells; observe before deciding whether to retry any effect. Native/browser APIs explicitly return unsupported_api at this migration checkpoint. No Node/Bun compatibility APIs or production catalog replacement."
    )]
    async fn rust_js(
        &self,
        Parameters(RustJsParams { code, timeout_ms }): Parameters<RustJsParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_js"), trace);
        let result = self.javascript.execute(
            code,
            Duration::from_millis(timeout_ms.unwrap_or(30_000)),
            cancellation,
        ).await;
        let mut content: Vec<_> = result.output.into_iter().map(ContentBlock::text).collect();
        if let Some(error) = result.error {
            span.finish(
                js_error_outcome(error.code),
                Some(SafeLabel::from_static(error.code)),
            );
            content.push(ContentBlock::text(format!("{}: {}", error.code, error.message)));
            CallToolResult::error(content)
        } else {
            span.finish(Outcome::Success, None);
            if content.is_empty() { content.push(ContentBlock::text("(no output)")); }
            CallToolResult::success(content)
        }
    }

    #[tool(
        name = "mcu_rust_js_reset",
        description = "Reset this connection's Rust JavaScript session. Immediately invalidate its running and queued cells; the next cell gets fresh bindings. Migration probe only."
    )]
    fn rust_js_reset(
        &self,
        Parameters(MigrationStatusParams {}): Parameters<MigrationStatusParams>,
    ) -> String {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_js_reset"), trace);
        let generation = self.javascript.reset();
        span.finish(Outcome::Success, None);
        format!("JavaScript runtime reset (generation {generation}); running and queued cells discarded")
    }
}
