#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustMenuAction {
    List,
    Invoke,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustMenuParams {
    /// List or invoke one exact app-menu command.
    action: RustMenuAction,
    /// Exact app name, bundle identifier, or decimal pid. The protected Apple menu is never available.
    app: String,
    /// For list, narrow to this exact top-level title.
    menu: Option<String>,
    /// For list, maximum depth 1..6, including the top-level item.
    depth: Option<usize>,
    /// For list, maximum 1..2000 rows.
    limit: Option<usize>,
    /// For invoke, exact title segments from the top-level item to one enabled leaf.
    path: Option<Vec<String>>,
}

#[tool_router(router = menu_tool_router)]
impl MigrationServer {
    #[tool(
        name = "mcu_rust_menu",
        description = "List a bounded app menu tree, or invoke one exact enabled leaf through background AXPress. System UI, Apple and app-menu submenus (including localized Services) are protected. Titles are literal, including shortcut suffixes. Invoke dispatches once, never retries an uncertain outcome, and returns successor observation when available. Migration probe only.",
        annotations(
            title = "List or invoke app menu",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    async fn rust_menu(
        &self,
        Parameters(params): Parameters<RustMenuParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let request = match params.action {
            RustMenuAction::List => {
                if params.path.is_some() {
                    return CallToolResult::error(vec![ContentBlock::text(
                        "invalid_input: path is only valid for invoke",
                    )]);
                }
                EngineRequest::MenuList(MenuListOptions {
                    target: app_target(params.app),
                    menu: params.menu,
                    depth: params.depth.unwrap_or(6),
                    limit: params.limit.unwrap_or(200),
                })
            }
            RustMenuAction::Invoke => {
                if params.menu.is_some() || params.depth.is_some() || params.limit.is_some() {
                    return CallToolResult::error(vec![ContentBlock::text(
                        "invalid_input: menu, depth and limit are only valid for list",
                    )]);
                }
                EngineRequest::MenuInvoke(MenuInvokeOptions {
                    target: app_target(params.app),
                    path: params.path.unwrap_or_default(),
                })
            }
        };
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_menu"), trace.clone());
        let result = self
            .cancellable_engine_call(request, trace.child(), cancellation)
            .await;
        match result {
            Ok(EngineResponse::MenuList(value)) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&value).expect("menu listing serializes"),
                )])
            }
            Ok(EngineResponse::MenuInvoke(value)) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&value).expect("menu action serializes"),
                )])
            }
            Ok(_) => {
                span.finish(
                    Outcome::Error,
                    Some(SafeLabel::from_static("rust_menu_response_mismatch")),
                );
                CallToolResult::error(vec![ContentBlock::text(
                    "rust_menu_failed: engine response mismatch",
                )])
            }
            Err(error) => {
                let outcome = error_outcome(&error);
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_menu_failed")),
                );
                let message = format!("rust_menu_failed: {error}");
                let mut result = CallToolResult::error(vec![ContentBlock::text(message.clone())]);
                result.structured_content = Some(serde_json::json!({
                    "ok": false, "code": error.code(), "outcome": outcome, "message": message,
                }));
                result
            }
        }
    }
}
