impl MigrationServer {
    async fn screenshot_tool(
        &self,
        app: String,
        window_id: Option<u32>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_screenshot"), trace.clone());
        let result = self
            .cancellable_engine_typed(
                EngineRequest::Capture(CaptureOptions {
                    target: app_target(app),
                    window_id,
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::Capture(value) => Some(value),
                    _ => None,
                },
                "capture",
            )
            .await;
        match result {
            Ok(capture) => {
                let metadata = serde_json::json!({
                    "app": capture.app,
                    "windowId": capture.window_id,
                    "frame": capture.frame,
                    "pixelWidth": capture.pixel_width,
                    "pixelHeight": capture.pixel_height,
                    "pixelsPerPoint": capture.pixels_per_point,
                    "redactions": capture.redactions,
                    "redactedRegions": capture.redacted_regions,
                    "captureEngine": capture.capture_engine,
                    "displays": capture.displays,
                    "confirmation": capture.confirmation,
                    "pngBytes": capture.png.len(),
                    "elapsedMs": capture.elapsed_ms,
                });
                let png = STANDARD.encode(capture.png);
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![
                    ContentBlock::text(metadata.to_string()),
                    ContentBlock::image(png, "image/png"),
                ])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_screenshot_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_screenshot_failed: {error}"
                ))])
            }
        }
    }
}
