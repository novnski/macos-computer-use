#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustJsParams {
    /// JavaScript in this MCP connection's persistent, re-declarable scope.
    code: String,
    /// Cell deadline including queue time (1–300000 ms, default 30000).
    timeout_ms: Option<u64>,
    /// Optional user-facing cell label; never included in telemetry content.
    title: Option<String>,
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
        description = "Evaluate persistent JavaScript in Rust/QuickJS. Use cua.getApp(app), then getAXState() for snapshot-qualified refs. App methods: press, click, setValue, selectText, insertText, typeText, pressKey, performSecondaryAction, getScreenshot and getLastResult. Observe explicitly before each action; never replay a failed cell. waitForInputMs opts into at most 5000 ms of input contention waiting within the cell deadline. nodeRepl.emitImage accepts bounded PNG bytes/data URLs (four images, 16 MiB total). Browser bindings via cua.getBrowser include scoped tabs, snapshots, strict locator subsets, downloads and clipboard text. Native app bindings also expose menus, windows, ref drag/context menus and identifier-based waits. cua.getActivity reads this session only. No full Playwright, coordinate input, rich paste or Node APIs. Migration interface only."
    )]
    async fn rust_js(
        &self,
        Parameters(RustJsParams { code, timeout_ms, title: _title }): Parameters<RustJsParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_js"), trace.clone());
        let result = self.javascript.execute_traced(
            code,
            Duration::from_millis(timeout_ms.unwrap_or(30_000)),
            cancellation,
            trace,
        ).await;
        let read_app_content=result.read_app_content;
        let mut content: Vec<_> = result.output.into_iter().map(|item| match item {
            mcu_js::JsOutput::Text(text) => ContentBlock::text(text),
            mcu_js::JsOutput::Image(image) => ContentBlock::image(STANDARD.encode(image.bytes), image.mime_type),
        }).collect();
        if read_app_content&&!self.migration_probe{content.insert(0,ContentBlock::text(format!("[macOS Computer Use] {}",self.result_shape.app_notice())));}
        if let Some(error) = result.error {
            span.finish(
                js_error_outcome(error.code),
                Some(SafeLabel::from_static(error.code)),
            );
            content.push(ContentBlock::text(format!("{}: {}", error.code, error.message)));
            if !result.effects.is_empty() {
                let effects = result.effects.iter().map(|effect| format!("{}: {}", effect.operation, effect.delivery)).collect::<Vec<_>>().join(", ");
                content.push(ContentBlock::text(format!("Native actions attempted before this cell failed: {effects}. Observe before deciding what to do; do not replay the cell automatically.")));
            }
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
