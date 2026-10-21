#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustPermissionsParams {}

#[tool_router(router = permissions_tool_router)]
impl MigrationServer {
    #[tool(
        name = "mcu_rust_permissions",
        description = "Passively read Accessibility and Screen Recording preflight plus bounded Screen Recording confirmation evidence. Never captures, requests permission, focuses or answers system UI. Capture success and prompt absence never prove the user's choice. Migration probe only.",
        annotations(read_only_hint = true, destructive_hint = false, idempotent_hint = true, open_world_hint = false)
    )]
    async fn rust_permissions(
        &self,
        Parameters(RustPermissionsParams {}): Parameters<RustPermissionsParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_permissions"), trace.clone());
        let result = self.cancellable_engine_typed(
            EngineRequest::Permissions,
            trace.child(),
            cancellation,
            |response| match response {
                EngineResponse::Permissions(value) => Some(value),
                _ => None,
            },
            "permissions",
        ).await;
        match result {
            Ok(status) => {
                let structured = serde_json::to_value(status).expect("permissions are serializable");
                let mut result = CallToolResult::success(vec![ContentBlock::text(structured.to_string())]);
                result.structured_content = Some(structured);
                span.finish(Outcome::Success, None);
                result
            },
            Err(error) => {
                span.finish(error_outcome(&error), Some(SafeLabel::from_static("rust_permissions_failed")));
                CallToolResult::error(vec![ContentBlock::text(format!("rust_permissions_failed: {error}"))])
            },
        }
    }
}
