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
        parameters: Parameters<RustJsParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let (mut result, publications, notice_reserved) = self
            .rust_js_with_publication(parameters, cancellation.clone())
            .await;
        // Probe results bypass ResultShape, so the JS output-shaping boundary is final here.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        if !self
            .commit_js_publications(publications, request_trace(), cancellation, deadline)
            .await
        {
            production_publication::publication_unconfirmed(&mut result, notice_reserved);
        }
        result
    }

    pub(crate) async fn rust_js_with_publication(
        &self,
        Parameters(RustJsParams {
            code,
            timeout_ms,
            title: _title,
        }): Parameters<RustJsParams>,
        cancellation: CancellationToken,
    ) -> (CallToolResult, Vec<js_output_shape::JsPublication>, bool) {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_js"), trace.clone());
        let result = self
            .javascript
            .execute_traced(
                code,
                Duration::from_millis(timeout_ms.unwrap_or(30_000)),
                cancellation,
                trace,
            )
            .await;
        let mut prefix = Vec::new();
        let mut suffix = Vec::new();
        let invalidated = result.error.as_ref().is_some_and(|error| {
            matches!(
                error.code,
                "timeout"
                    | "cancelled"
                    | "generation_invalidated"
                    | "runtime_failure"
                    | "background_work_refused"
            )
        });
        if invalidated
            && self
                .javascript
                .wait_publication_drain(std::time::Instant::now() + Duration::from_secs(2))
                .await
                .is_err()
        {
            suffix.push(
                "reset_unconfirmed: a prior JavaScript publication is still draining".to_owned(),
            );
        }
        if result.read_app_content && !self.migration_probe {
            prefix.push(format!(
                "[macOS Computer Use] {}",
                self.result_shape.app_notice()
            ));
        }
        let failed = if let Some(error) = result.error {
            span.finish(
                js_error_outcome(error.code),
                Some(SafeLabel::from_static(error.code)),
            );
            suffix.push(format!("{}: {}", error.code, error.message));
            if !result.effects.is_empty() {
                let effects = result
                    .effects
                    .iter()
                    .map(|effect| format!("{}: {}", effect.operation, effect.delivery))
                    .collect::<Vec<_>>()
                    .join(", ");
                suffix.push(format!("Native actions attempted before this cell failed: {effects}. Observe before deciding what to do; do not replay the cell automatically."));
            }
            true
        } else {
            span.finish(Outcome::Success, None);
            false
        };
        let notice_reserved = !failed && !result.explicit_observations.is_empty();
        let (mut content, publications) = js_output_shape::content(
            result.output,
            result.protected_output_indices,
            prefix,
            suffix,
            js_output_shape::PublicationInputs {
                observations: result.explicit_observations,
                notice_reserved,
                generation: result.generation,
                reset_cancellation: result.publication_reset,
            },
        );
        if content.is_empty() {
            content.push(ContentBlock::text("(no output)"));
        }
        (
            if failed {
                CallToolResult::error(content)
            } else {
                CallToolResult::success(content)
            },
            if failed { vec![] } else { publications },
            notice_reserved,
        )
    }

    #[tool(
        name = "mcu_rust_js_reset",
        description = "Reset this connection's Rust JavaScript session. Immediately invalidate its running and queued cells; the next cell gets fresh bindings. Migration probe only."
    )]
    async fn rust_js_reset(
        &self,
        Parameters(MigrationStatusParams {}): Parameters<MigrationStatusParams>,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_js_reset"), trace);
        let generation = self.javascript.reset();
        match self
            .javascript
            .wait_publication_drain(std::time::Instant::now() + Duration::from_secs(2))
            .await
        {
            Ok(()) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(format!(
                    "JavaScript runtime reset (generation {generation}); running and queued cells discarded"
                ))])
            }
            Err(error) => {
                span.finish(
                    Outcome::Error,
                    Some(SafeLabel::from_static("reset_unconfirmed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "reset_unconfirmed: {} (generation {generation})",
                    error.message
                ))])
            }
        }
    }
}
