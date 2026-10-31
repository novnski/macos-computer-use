#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustRecordingStartParams {
    /// Exact app name, bundle ID, PID, or frontmost. Only one owned window is captured.
    app: String,
    window_id: Option<u32>,
    /// Sampled video rate, 1–5 frames per second. Default 2.
    fps: Option<u8>,
    /// Maximum recording duration, 1–300 seconds. Default 60.
    max_duration_seconds: Option<u16>,
    /// Maximum finalized bytes, 65536–268435456. Default 16777216.
    max_bytes: Option<u64>,
    /// Audio is unsupported and true is refused.
    audio: Option<bool>,
    /// Only asset_writer supports the per-frame privacy gate.
    engine: Option<String>,
}
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustRecordingIdParams {
    recording_id: String,
}
#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustRecordingStatusParams {
    /// Omit after an uncertain start to inspect this session's newest recording without replaying.
    recording_id: Option<String>,
}

#[tool_router(router = recording_tool_router)]
impl MigrationServer {
    #[tool(
        name = "mcu_rust_recording_start",
        description = "Start one session-owned app/window MP4 recording at 1–5 fps, without audio. Every sampled frame passes exact window ownership and fresh secure-field privacy scans. Returns a recording ID; poll status or explicitly stop. Unsupported modes refuse. Never replay a start with an uncertain outcome. Migration probe only."
    )]
    async fn rust_recording_start(
        &self,
        Parameters(params): Parameters<RustRecordingStartParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.recording_tool(
            EngineRequest::RecordingStart(mcu_engine::RecordingOptions {
                target: app_target(params.app),
                window_id: params.window_id,
                fps: params.fps.unwrap_or(2),
                max_duration_seconds: params.max_duration_seconds.unwrap_or(60),
                max_bytes: params.max_bytes.unwrap_or(16_777_216),
                audio: params.audio.unwrap_or(false),
                engine: params.engine.unwrap_or_else(|| "asset_writer".into()),
                owner_pid: std::process::id(),
                directory:None,
                label:None,
                max_duration_ms:None,
            }),
            "mcp.rust_recording_start",
            cancellation,
        )
        .await
    }
    #[tool(
        name = "mcu_rust_recording_status",
        description = "Read a recording owned by this MCP session. path appears only after successful private MP4 finalization. A different session cannot inspect the recording. Migration probe only."
    )]
    async fn rust_recording_status(
        &self,
        Parameters(params): Parameters<RustRecordingStatusParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.recording_tool(
            EngineRequest::RecordingStatus {
                recording_id: params.recording_id,
            },
            "mcp.rust_recording_status",
            cancellation,
        )
        .await
    }
    #[tool(
        name = "mcu_rust_recording_stop",
        description = "Request stop and bounded finalization of this session's recording. Repeated stops return its terminal status. If stop is pending, inspect status; do not replay start. Migration probe only."
    )]
    async fn rust_recording_stop(
        &self,
        Parameters(params): Parameters<RustRecordingIdParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.recording_tool(
            EngineRequest::RecordingStop {
                recording_id: params.recording_id,
            },
            "mcp.rust_recording_stop",
            cancellation,
        )
        .await
    }
}
impl MigrationServer {
    async fn recording_tool(
        &self,
        request: EngineRequest,
        operation: &'static str,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self.telemetry.span(SafeLabel::from_static(operation), trace.clone());
        match self
            .cancellable_engine_call(request, trace.child(), cancellation)
            .await
        {
            Ok(EngineResponse::Recording(status)) => {
                let mut content = vec![ContentBlock::text(
                    serde_json::to_string(&status).expect("recording status serializes"),
                )];
                if let Some(path) = &status.path {
                    let uri = recording_file_uri(path);
                    content.push(ContentBlock::resource_link(
                        rmcp::model::Resource::new(uri, "recording.mp4")
                            .with_mime_type("video/mp4")
                            .with_size(status.bytes),
                    ));
                }
                let mut result = CallToolResult::success(content);
                result.structured_content = Some(serde_json::json!({"ok": true, "data": status}));
                span.finish(Outcome::Success, None);
                result
            }
            Ok(_) => {
                span.finish(Outcome::Error, Some(SafeLabel::from_static("recording_response_mismatch")));
                CallToolResult::error(vec![ContentBlock::text("recording_response_mismatch")])
            }
            Err(error) => {
                span.finish(error_outcome(&error), Some(SafeLabel::from_static("recording_failed")));
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "{}: {}",
                    error.code(),
                    error
                ))])
            }
        }
    }
}

fn recording_file_uri(path: &str) -> String {
    use std::fmt::Write as _;
    let mut uri = String::from("file://");
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~') {
            uri.push(char::from(byte));
        } else {
            let _ = write!(uri, "%{byte:02X}");
        }
    }
    uri
}
