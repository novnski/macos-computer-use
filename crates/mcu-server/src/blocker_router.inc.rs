#[tool_router(router = blocker_tool_router)]
impl MigrationServer {
    /// Passive, standalone blocker report with no observation/action authority.
    #[tool(
        name = "mcu_rust_blockers",
        description = "Read-only: report target-owned modal UI plus protected, Settings and bounded overlapping foreign modal context. Without app, report on-screen protected/Settings UI only. Protected entries are user-only. Never focuses, captures, acts, or creates observation authority. Migration probe only.",
        annotations(
            title = "Report blocking modal UI",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn rust_blockers(
        &self,
        Parameters(RustBlockersParams { app }): Parameters<RustBlockersParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_blockers"), trace.clone());
        let result = self
            .cancellable_engine_typed(
                EngineRequest::Blockers(mcu_engine::BlockerOptions::bounded(
                    app.map(app_target),
                    400,
                    16,
                )),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::Blockers(value) => Some(value),
                    _ => None,
                },
                "blockers",
            )
            .await;
        match result {
            Ok(snapshot) => {
                span.finish(Outcome::Success, None);
                present_blocker_snapshot(snapshot)
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_blockers_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_blockers_failed: {error}"
                ))])
            }
        }
    }
}
