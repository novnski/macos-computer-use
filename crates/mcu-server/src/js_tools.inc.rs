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
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> CallToolResult {
        let turn = self
            .progress_registry
            .cell_turn(&context.id, &cancellation)
            .await;
        let (mut result, publications, notice_reserved) = mcp_progress_transport::with_cell_turn(
            turn,
            self.rust_js_with_publication(parameters, cancellation.clone()),
        )
        .await;
        // Probe results bypass ResultShape, so the JS output-shaping boundary is final here.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        if !self
            .commit_js_publications(publications, Vec::new(), request_trace(), cancellation, deadline)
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
        // Reset completion waits for this cell's cleanup, not just for its evaluation.
        let _cell = self.native_bridge.cells.clone().read_owned().await;
        let reply = self.javascript.submit_traced(
            code,
            Duration::from_millis(timeout_ms.unwrap_or(30_000)),
            cancellation,
            trace,
        );
        // The cell is queued, so the connection's next cell may queue behind it now.
        mcp_progress_transport::pass_cell_turn();
        let result = reply.await;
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
        let terminal_error = result.error.as_ref().map(|error| error.code);
        let mut failed = if let Some(error) = result.error {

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

            false
        };
        // Runs before anything can report this cell finished. The token is fresh because the
        // cell's own is usually already cancelled here.
        if failed {
            let (observations, system) = self.native_bridge.finish_failed_cell(result.cell_id);
            if !self
                .native_bridge
                .caller
                .revoke_authority(observations, system, request_trace())
                .await
            {
                suffix.push(production_publication::REVOKE_UNCONFIRMED.to_owned());
            }
        }
        let candidates = result
            .explicit_observations
            .iter()
            .map(|candidate| (candidate.observation_id.clone(), candidate.app_pid))
            .collect::<Vec<_>>();
        let cell_id = result.cell_id;
        let mut notice_reserved = !failed && !result.explicit_observations.is_empty();
        let client = self.client_label.lock().expect("client label").clone().unwrap_or_default();
        let (mut content, publications, image_failed) = js_output_shape::content(
            result.output,
            result.protected_output_indices,
            prefix,
            suffix,
            js_output_shape::PublicationInputs {
                observations: result.explicit_observations,
                notice_reserved,
                generation: result.generation,
                reset_cancellation: result.publication_reset,
                image_failure_notice: (!result.effects.is_empty()).then(|| format!("Native actions attempted before image output failed: {}. Observe before deciding what to do; do not replay the cell automatically.", result.effects.iter().map(|effect| format!("{}: {}", effect.operation, effect.delivery)).collect::<Vec<_>>().join(", "))),
            },
            &self.result_shape,
            &client,
        );
        if image_failed && !failed {
            failed = true;
            let (observations, system) = self.native_bridge.finish_failed_cell(cell_id);
            if !self.native_bridge.caller.revoke_authority(observations, system, request_trace()).await {
                content.push(ContentBlock::text(production_publication::REVOKE_UNCONFIRMED));
            }
        }
        let terminal_error = terminal_error.or(image_failed.then_some("image_output_failed"));
        span.finish(terminal_error.map_or(Outcome::Success, js_error_outcome), terminal_error.map(SafeLabel::from_static));
        if content.is_empty() {
            content.push(ContentBlock::text("(no output)"));
        }
        let mut output = if failed {
            CallToolResult::error(content)
        } else {
            CallToolResult::success(content)
        };
        if !failed {
            let ids = candidates.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>();
            self.native_bridge.finish_accepted_cell(cell_id, &ids);
            // Output shaping dropped these before any witness. Only warn if nothing else showed
            // this app, because a read replaces an older look of the same app.
            let dropped = candidates
                .iter()
                .filter(|(id, _)| !publications.iter().any(|item| item.observation_id == *id))
                .collect::<Vec<_>>();
            let unseen = dropped
                .iter()
                .any(|(_, pid)| !publications.iter().any(|item| item.app_pid == *pid));
            let dropped = dropped.into_iter().map(|(id, _)| id.clone()).collect::<Vec<_>>();
            for id in &dropped {
                self.native_bridge.drop_candidate(id);
            }
            let revoked = self
                .native_bridge
                .caller
                .revoke_authority(dropped, Vec::new(), request_trace())
                .await;
            if unseen || !revoked {
                production_publication::publication_unconfirmed(&mut output, notice_reserved);
                // The text budget reserved one notice; a later commit failure must not add another.
                notice_reserved = false;
            }
        }
        (
            output,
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
        match self.javascript_settled().await {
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
