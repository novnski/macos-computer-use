#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustDisplayScreenshotParams {
    /// One active display ID, obtainable from window screenshot display metadata.
    #[schemars(range(min = 1))]
    display_id: u32,
    /// Optional narrowing filter: 1–50 exact app names, bundle IDs or decimal PIDs.
    /// Missing apps produce neutral fill; ambiguous names refuse. Cannot include excluded apps.
    #[schemars(length(min = 1, max = 50))]
    apps: Option<Vec<String>>,
}

#[tool_router(router = display_capture_tool_router)]
impl MigrationServer {
    #[tool(
        name = "mcu_rust_display_screenshot",
        description = "Capture one active display as an upright PNG composed only from eligible on-screen regular-app windows. apps optionally narrows owners (1–50 exact names, bundle IDs or PIDs). Blocked, never-capture, worker, system UI, menus and desktop pixels are omitted over neutral #28282c; secure fields are filled #787878. Any incomplete privacy scan or changing selected geometry refuses the entire image. No video or replay. Migration probe only."
    )]
    async fn rust_display_screenshot(
        &self,
        Parameters(params): Parameters<RustDisplayScreenshotParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(SafeLabel::from_static("mcp.rust_display_screenshot"), trace.clone());
        let result = self.cancellable_engine_typed(
            EngineRequest::CaptureDisplay(mcu_engine::DisplayCaptureOptions {
                display_id: params.display_id,
                apps: params.apps,
            }),
            trace.child(), cancellation,
            |response| match response {
                EngineResponse::CaptureDisplay(value) => Some(value),
                _ => None,
            }, "display_capture",
        ).await;
        match result {
            Ok(capture) => {
                let metadata = serde_json::json!({
                    "display": capture.display,
                    "pixelWidth": capture.pixel_width,
                    "pixelHeight": capture.pixel_height,
                    "windows": capture.windows,
                    "excludedWindows": capture.excluded_windows,
                    "redactions": capture.redactions,
                    "captureEngine": capture.capture_engine,
                    "background": capture.background,
                    "confirmation": capture.confirmation,
                    "pngBytes": capture.png.len(),
                    "elapsedMs": capture.elapsed_ms,
                });
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(metadata.to_string()),
                    ContentBlock::image(STANDARD.encode(capture.png), "image/png")])
            }
            Err(error) => {
                span.finish(error_outcome(&error), Some(SafeLabel::from_static("rust_display_screenshot_failed")));
                CallToolResult::error(vec![ContentBlock::text(format!("rust_display_screenshot_failed: {error}"))])
            }
        }
    }
}
