use std::{path::PathBuf, process::ExitCode, sync::Arc, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_engine::{
    AppTarget, AxActionOptions, CaptureOptions, DEFAULT_ENGINE_FRAME_BYTES, EngineError,
    EngineService, EngineSocketClient, InsertTextOptions, LocalEngine, ObserveOptions,
    ObservedAction, PressKeyOptions, PressOptions, SelectTextOptions, SetValueOptions,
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
    engine: Arc<dyn EngineService>,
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
struct RustPressKeyParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// One background-safe key, optionally prefixed by modifier names joined with `+`.
    key: String,
    /// Optional hold duration from 0 through 10000 ms.
    duration_ms: Option<u64>,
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

// The migration catalog and runtime are split into cohesive fragments to stay reviewable.
include!("tools.inc.rs");
include!("runtime.inc.rs");
