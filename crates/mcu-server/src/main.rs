use std::{process::ExitCode, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_engine::{
    AppTarget, AxActionOptions, CaptureOptions, EngineError, InsertTextOptions, LocalEngine,
    ObserveOptions, ObservedAction, PressOptions, SelectTextOptions, SetValueOptions,
    TextSelection,
};
use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{Level, SafeLabel, Telemetry, TelemetryConfig};
use rmcp::{
    ServiceExt,
    handler::server::wrapper::Parameters,
    model::{CallToolResult, ContentBlock},
    schemars, tool, tool_router,
    transport::stdio,
};
use serde::{Deserialize, Serialize};

#[derive(Clone)]
struct MigrationServer {
    telemetry: Telemetry,
    engine: LocalEngine,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct MigrationStatusParams {}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustObserveParams {
    /// Exact app name, bundle identifier, decimal pid, or "frontmost".
    app: String,
    /// Maximum number of metadata-only Accessibility nodes (1–2000).
    limit: Option<usize>,
    /// Maximum tree depth (1–32).
    max_depth: Option<usize>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustScreenshotParams {
    /// Exact app name, bundle identifier, decimal pid, or "frontmost".
    app: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustPressParams {
    /// One-use UUID returned by mcu_rust_observe.
    observation_id: String,
    /// Element id from the same observation.
    element_id: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustAxAction {
    Increment,
    Decrement,
}

impl From<RustAxAction> for ObservedAction {
    fn from(value: RustAxAction) -> Self {
        match value {
            RustAxAction::Increment => Self::Increment,
            RustAxAction::Decrement => Self::Decrement,
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustAxActionParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Element id from the same observation.
    element_id: String,
    /// Bounded allowlist; arbitrary Accessibility action names are rejected by schema.
    action: RustAxAction,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustSetValueParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Observed text field or text area id.
    element_id: String,
    /// Replacement value. The engine caps this at 100000 characters and never logs it.
    text: String,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustTextSelection {
    Text,
    CursorBefore,
    CursorAfter,
}

impl From<RustTextSelection> for TextSelection {
    fn from(value: RustTextSelection) -> Self {
        match value {
            RustTextSelection::Text => Self::Text,
            RustTextSelection::CursorBefore => Self::CursorBefore,
            RustTextSelection::CursorAfter => Self::CursorAfter,
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustSelectTextParams {
    observation_id: String,
    element_id: String,
    /// Exact non-empty substring to select or place the cursor around.
    text: String,
    /// Optional adjacent context for disambiguation.
    prefix: Option<String>,
    /// Optional adjacent context for disambiguation.
    suffix: Option<String>,
    selection: RustTextSelection,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustInsertTextParams {
    observation_id: String,
    element_id: String,
    /// Non-empty text inserted at or replacing the observed selection.
    text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationStatus {
    runtime: &'static str,
    phase: &'static str,
    production_ready: bool,
    legacy_fallbacks: u8,
    telemetry_schema: u8,
}

#[tool_router(server_handler)]
impl MigrationServer {
    /// Foundation-only MCP conformance probe. This tool is not part of the production catalog.
    #[tool(
        name = "mcu_migration_status",
        description = "Report the Rust migration probe state. Available only in explicit migration-probe mode."
    )]
    fn migration_status(
        &self,
        Parameters(MigrationStatusParams {}): Parameters<MigrationStatusParams>,
    ) -> String {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.migration_status"), trace);
        let result = MigrationStatus {
            runtime: "rust",
            phase: "native_read_path",
            production_ready: false,
            legacy_fallbacks: 0,
            telemetry_schema: 1,
        };
        span.finish(Outcome::Success, None);
        serde_json::to_string(&result).expect("migration status is serializable")
    }

    /// Bounded, passive Accessibility tree probe with scalar values and secure-field redaction.
    #[tool(
        name = "mcu_rust_observe",
        description = "Read a bounded Accessibility tree with scalar values and secure-field redaction through the Rust engine. Migration probe only; sends no input and shows no permission prompt."
    )]
    fn rust_observe(
        &self,
        Parameters(RustObserveParams {
            app,
            limit,
            max_depth,
        }): Parameters<RustObserveParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_observe"), trace.clone());
        let target = app_target(app);
        match self.engine.observe(
            ObserveOptions::bounded(target, limit.unwrap_or(100), max_depth.unwrap_or(12)),
            trace.child(),
        ) {
            Ok(observation) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&observation).expect("Rust observation is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    Outcome::Error,
                    Some(SafeLabel::from_static("rust_observe_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_observe_failed: {error}"
                ))])
            }
        }
    }

    /// Dispatch one guarded AXPress from a fresh Rust observation.
    #[tool(
        name = "mcu_rust_press",
        description = "Press one identified control after revalidating its Rust observation. The observation is consumed immediately before dispatch and can never be replayed. A successful paired read returns the next observationId, elements and effect; otherwise requiresObservation stays true. Migration probe only."
    )]
    fn rust_press(
        &self,
        Parameters(RustPressParams {
            observation_id,
            element_id,
        }): Parameters<RustPressParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_press"), trace.clone());
        match self.engine.press(
            PressOptions {
                observation_id,
                element_id,
            },
            trace.child(),
        ) {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust press result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = match error {
                    EngineError::StaleObservation
                    | EngineError::ElementNotObserved
                    | EngineError::ElementChanged
                    | EngineError::ElementIdentityUnavailable
                    | EngineError::ElementDisabled
                    | EngineError::ActionUnsupported(_)
                    | EngineError::ActionPreparation(_)
                    | EngineError::InvalidInput(_)
                    | EngineError::SecureField
                    | EngineError::ValueTargetUnsupported
                    | EngineError::TextNotFound
                    | EngineError::AmbiguousText => Outcome::Refused,
                    EngineError::AccessibilityActionOutcomeUnknown(_) => Outcome::Unknown,
                    _ => Outcome::Error,
                };
                span.finish(outcome, Some(SafeLabel::from_static("rust_press_failed")));
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_press_failed: {error}"
                ))])
            }
        }
    }

    /// Dispatch one allowlisted value adjustment from a fresh Rust observation.
    #[tool(
        name = "mcu_rust_ax_action",
        description = "Perform AXIncrement or AXDecrement on one revalidated observed control. Authority, successor observation and no-replay behavior match mcu_rust_press. Migration probe only."
    )]
    fn rust_ax_action(
        &self,
        Parameters(RustAxActionParams {
            observation_id,
            element_id,
            action,
        }): Parameters<RustAxActionParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_ax_action"), trace.clone());
        match self.engine.ax_action(
            AxActionOptions {
                observation_id,
                element_id,
                action: action.into(),
            },
            trace.child(),
        ) {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust AX action result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = match error {
                    EngineError::StaleObservation
                    | EngineError::ElementNotObserved
                    | EngineError::ElementChanged
                    | EngineError::ElementIdentityUnavailable
                    | EngineError::ElementDisabled
                    | EngineError::ActionUnsupported(_)
                    | EngineError::ActionPreparation(_)
                    | EngineError::InvalidInput(_)
                    | EngineError::SecureField
                    | EngineError::ValueTargetUnsupported
                    | EngineError::TextNotFound
                    | EngineError::AmbiguousText => Outcome::Refused,
                    EngineError::AccessibilityActionOutcomeUnknown(_) => Outcome::Unknown,
                    _ => Outcome::Error,
                };
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_ax_action_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_ax_action_failed: {error}"
                ))])
            }
        }
    }

    /// Set one observed non-secure text field or text area's Accessibility value.
    #[tool(
        name = "mcu_rust_set_value",
        description = "Replace one revalidated, non-secure AXTextField or AXTextArea value. Secure and unsupported controls refuse before consuming authority. The value is never logged. Migration probe only."
    )]
    fn rust_set_value(
        &self,
        Parameters(RustSetValueParams {
            observation_id,
            element_id,
            text,
        }): Parameters<RustSetValueParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_set_value"), trace.clone());
        match self.engine.set_value(
            SetValueOptions {
                observation_id,
                element_id,
                text,
            },
            trace.child(),
        ) {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust set-value result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = match error {
                    EngineError::StaleObservation
                    | EngineError::ElementNotObserved
                    | EngineError::ElementChanged
                    | EngineError::ElementIdentityUnavailable
                    | EngineError::ElementDisabled
                    | EngineError::ActionUnsupported(_)
                    | EngineError::ActionPreparation(_)
                    | EngineError::InvalidInput(_)
                    | EngineError::SecureField
                    | EngineError::ValueTargetUnsupported
                    | EngineError::TextNotFound
                    | EngineError::AmbiguousText => Outcome::Refused,
                    EngineError::AccessibilityActionOutcomeUnknown(_) => Outcome::Unknown,
                    _ => Outcome::Error,
                };
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_set_value_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_set_value_failed: {error}"
                ))])
            }
        }
    }

    /// Select one exact unique substring or place the cursor around it.
    #[tool(
        name = "mcu_rust_select_text",
        description = "Select an exact unique substring in an observed non-secure text control, optionally disambiguated by adjacent prefix/suffix, or place the cursor before/after it. Uses UTF-16 AX ranges. Migration probe only."
    )]
    fn rust_select_text(
        &self,
        Parameters(RustSelectTextParams {
            observation_id,
            element_id,
            text,
            prefix,
            suffix,
            selection,
        }): Parameters<RustSelectTextParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_select_text"),
            trace.clone(),
        );
        match self.engine.select_text(
            SelectTextOptions {
                observation_id,
                element_id,
                text,
                prefix,
                suffix,
                selection: selection.into(),
            },
            trace.child(),
        ) {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result)
                        .expect("Rust select-text result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = match error {
                    EngineError::StaleObservation
                    | EngineError::ElementNotObserved
                    | EngineError::ElementChanged
                    | EngineError::ElementIdentityUnavailable
                    | EngineError::ElementDisabled
                    | EngineError::ActionUnsupported(_)
                    | EngineError::ActionPreparation(_)
                    | EngineError::InvalidInput(_)
                    | EngineError::SecureField
                    | EngineError::ValueTargetUnsupported
                    | EngineError::TextNotFound
                    | EngineError::AmbiguousText => Outcome::Refused,
                    EngineError::AccessibilityActionOutcomeUnknown(_) => Outcome::Unknown,
                    _ => Outcome::Error,
                };
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_select_text_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_select_text_failed: {error}"
                ))])
            }
        }
    }

    /// Insert text at the observed non-secure control's current selection.
    #[tool(
        name = "mcu_rust_insert_text",
        description = "Insert non-empty text at or replace the observed selection in a revalidated, non-secure AXTextField or AXTextArea. The text is never logged. Migration probe only."
    )]
    fn rust_insert_text(
        &self,
        Parameters(RustInsertTextParams {
            observation_id,
            element_id,
            text,
        }): Parameters<RustInsertTextParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_insert_text"),
            trace.clone(),
        );
        match self.engine.insert_text(
            InsertTextOptions {
                observation_id,
                element_id,
                text,
            },
            trace.child(),
        ) {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result)
                        .expect("Rust insert-text result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = match error {
                    EngineError::StaleObservation
                    | EngineError::ElementNotObserved
                    | EngineError::ElementChanged
                    | EngineError::ElementIdentityUnavailable
                    | EngineError::ElementDisabled
                    | EngineError::ActionUnsupported(_)
                    | EngineError::ActionPreparation(_)
                    | EngineError::InvalidInput(_)
                    | EngineError::SecureField
                    | EngineError::ValueTargetUnsupported
                    | EngineError::TextNotFound
                    | EngineError::AmbiguousText => Outcome::Refused,
                    EngineError::AccessibilityActionOutcomeUnknown(_) => Outcome::Unknown,
                    _ => Outcome::Error,
                };
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_insert_text_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_insert_text_failed: {error}"
                ))])
            }
        }
    }

    /// Capture the target's focused window through the Rust native engine.
    #[tool(
        name = "mcu_rust_screenshot",
        description = "Capture one app's focused window as PNG through the Rust engine. Migration probe only; sends no input and shows no permission prompt."
    )]
    fn rust_screenshot(
        &self,
        Parameters(RustScreenshotParams { app }): Parameters<RustScreenshotParams>,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_screenshot"), trace.clone());
        match self.engine.capture(
            CaptureOptions {
                target: app_target(app),
            },
            trace.child(),
        ) {
            Ok(capture) => {
                let metadata = serde_json::json!({
                    "app": capture.app,
                    "windowId": capture.window_id,
                    "frame": capture.frame,
                    "pixelWidth": capture.pixel_width,
                    "pixelHeight": capture.pixel_height,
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
                    Outcome::Error,
                    Some(SafeLabel::from_static("rust_screenshot_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_screenshot_failed: {error}"
                ))])
            }
        }
    }
}

fn app_target(app: String) -> AppTarget {
    if app.eq_ignore_ascii_case("frontmost") {
        AppTarget::Frontmost
    } else if let Ok(pid) = app.parse::<i32>() {
        AppTarget::Pid { pid }
    } else {
        AppTarget::Query { query: app }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    if std::env::var("MACOS_COMPUTER_USE_MIGRATION_PROBE").as_deref() != Ok("1") {
        eprintln!(
            "mcu-server is a migration probe, not the production server; set \
             MACOS_COMPUTER_USE_MIGRATION_PROBE=1 only in the Rust foundation E2E suite"
        );
        return ExitCode::from(78);
    }

    let telemetry = match TelemetryConfig::new("mcu-server").and_then(Telemetry::start) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("mcu-server telemetry setup failed: {error}");
            return ExitCode::from(70);
        }
    };
    telemetry
        .event(Level::Info, "server_start", None)
        .label("mode", SafeLabel::from_static("migration_probe"))
        .emit();

    let observation_ttl = std::env::var("MACOS_COMPUTER_USE_MIGRATION_OBSERVATION_TTL_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .map(|value| Duration::from_millis(value.clamp(50, 60_000)))
        .unwrap_or_else(|| Duration::from_secs(60));
    let service = match (MigrationServer {
        telemetry: telemetry.clone(),
        engine: LocalEngine::with_observation_ttl(telemetry.clone(), observation_ttl),
    })
    .serve(stdio())
    .await
    {
        Ok(value) => value,
        Err(error) => {
            telemetry
                .event(Level::Error, "server_start_failed", None)
                .label("errorCode", SafeLabel::from_static("mcp_serve_failed"))
                .emit();
            let _ = telemetry.flush(Duration::from_secs(1));
            eprintln!("mcu-server failed to serve stdio: {error}");
            return ExitCode::from(70);
        }
    };

    let outcome = service.waiting().await;
    telemetry
        .event(
            if outcome.is_ok() {
                Level::Info
            } else {
                Level::Error
            },
            "server_stop",
            None,
        )
        .flag("clean", outcome.is_ok())
        .emit();
    let _ = telemetry.shutdown(Duration::from_secs(1));
    match outcome {
        Ok(_) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("mcu-server transport failed: {error}");
            ExitCode::from(70)
        }
    }
}
