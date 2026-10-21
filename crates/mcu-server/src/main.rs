use std::{path::PathBuf, process::ExitCode, sync::Arc, time::Duration};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use mcu_engine::{
    AppTarget, AxActionOptions, CaptureOptions, ClickOptions, DEFAULT_ENGINE_FRAME_BYTES,
    DragOptions, EngineError, EngineRequest, EngineResponse, EngineService, EngineSocketClient,
    InsertTextOptions, KeyDelivery, LocalEngine, MenuInvokeOptions, MenuListOptions,
    MovePointerOptions, ObserveOptions, ObservedAction, PointerButton, PointerRouteRequest,
    PressKeyOptions, PressOptions, RequestControl, ScrollDirection, ScrollOptions,
    SelectTextOptions, SetValueOptions, TextRoute, TextSelection, TypeTextMode, TypeTextOptions,
};
use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{Level, SafeLabel, Telemetry, TelemetryConfig};
use rmcp::{
    ServerHandler, ServiceExt,
    handler::server::wrapper::Parameters,
    model::{CallToolResult, ContentBlock},
    schemars, tool, tool_handler, tool_router,
    transport::stdio,
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Clone)]
struct MigrationServer {
    telemetry: Telemetry,
    engine: Arc<dyn EngineService>,
    remote_engine: Option<EngineSocketClient>,
    lifetime: CancellationToken,
    session_id: String,
}

impl MigrationServer {
    async fn cancellable_engine_typed<T: Send>(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        cancellation: CancellationToken,
        extract: fn(EngineResponse) -> Option<T>,
        expected: &'static str,
    ) -> Result<T, EngineError> {
        let response = self
            .cancellable_engine_call(request, trace, cancellation)
            .await?;
        extract(response).ok_or_else(|| {
            EngineError::Transport(format!(
                "engine request returned a mismatched {expected} response"
            ))
        })
    }

    async fn cancellable_engine_call(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        cancellation: CancellationToken,
    ) -> Result<EngineResponse, EngineError> {
        // Establish inline workflow budgets at admission, before Tokio can queue a blocking
        // task. Engine-local bounds only begin after that queue has already been drained.
        let timeout_ms = match &request {
            EngineRequest::Wait(options) if (1..=30_000).contains(&options.timeout_ms) => {
                Some(options.timeout_ms)
            }
            EngineRequest::Batch(options) | EngineRequest::Workflow(options)
                if (1..=60_000).contains(&options.timeout_ms) =>
            {
                Some(options.timeout_ms)
            }
            _ => None,
        };
        let control = timeout_ms.map_or_else(
            || RequestControl::for_session(self.session_id.clone()),
            |timeout| {
                RequestControl::with_timeout_for_session(
                    Duration::from_millis(timeout),
                    self.session_id.clone(),
                )
            },
        );
        let lifetime = self.lifetime.clone();
        if let Some(remote) = self.remote_engine.clone() {
            let id = Uuid::new_v4();
            let call_remote = remote.clone();
            let call_control = control.clone();
            let mut task = tokio::task::spawn_blocking(move || {
                call_remote.handle_with_id(id, request, trace, call_control)
            });
            let cancelled = async move {
                tokio::select! {
                    _ = cancellation.cancelled() => {},
                    _ = lifetime.cancelled() => {},
                }
            };
            tokio::select! {
                result = &mut task => join_engine(result),
                _ = cancelled => {
                    // A remote cancel can precede the queued local task's first connection.
                    // Retire both controls so that task cannot dispatch after cancellation.
                    control.cancel();
                    // A saturated host can reject the separate cancel connection. Preserve the
                    // original request's own terminal outcome. Watched calls also cancel through
                    // peer EOF without needing another host admission slot.
                    let _ = remote.cancel(id);
                    tokio::time::timeout(Duration::from_secs(5), &mut task)
                        .await
                        .map_err(|_| EngineError::Transport(
                            "cancelled engine call did not return its terminal outcome".to_string(),
                        ))
                        .and_then(join_engine)
                }
            }
        } else {
            // Only a task that has not entered after cancellation is provably unable to dispatch.
            let mutating = cancellation_can_mutate(&request);
            let claimed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let task_claimed = claimed.clone();
            let lifetime = self.lifetime.clone();
            let engine = self.engine.clone();
            let call_control = control.clone();
            let cancellation_trace = trace.clone();
            let mut task = tokio::task::spawn_blocking(move || {
                if task_claimed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    return Err(EngineError::CancelledBeforeDispatch);
                }
                engine.handle_controlled(request, trace, call_control)
            });
            let cancelled = async move {
                tokio::select! {
                    _ = cancellation.cancelled() => {},
                    _ = lifetime.cancelled() => {},
                }
            };
            tokio::select! {
                result = &mut task => join_engine(result),
                _ = cancelled => {
                    control.cancel();
                    cancelled_local_engine_call(&mut task, &claimed, mutating, &self.telemetry, &cancellation_trace).await
                }
            }
        }
    }
}

fn join_engine(
    result: Result<Result<EngineResponse, EngineError>, tokio::task::JoinError>,
) -> Result<EngineResponse, EngineError> {
    result.map_err(|error| EngineError::Transport(format!("engine task failed: {error}")))?
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustObserveParams {
    /// Exact app name, bundle identifier, decimal pid, or "frontmost".
    app: String,
    /// Maximum number of metadata-only Accessibility nodes (1–2000).
    limit: Option<usize>,
    /// Maximum tree depth (1–32).
    max_depth: Option<usize>,
    /// Model-facing result form. Defaults to compact text; JSON remains compact.
    #[serde(default)]
    format: RustObserveFormat,
    /// Present every row or only actionable controls and structural anchors.
    #[serde(default)]
    filter: RustObserveFilter,
    /// Add the target app's bounded, passive modal-blocker report.
    #[serde(default, rename = "includeBlockers")]
    include_blockers: bool,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustBlockersParams {
    /// Optional exact app name, bundle identifier, decimal pid, or "frontmost".
    app: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustScreenshotParams {
    /// Exact app name, bundle identifier, decimal pid, or "frontmost".
    app: String,
    /// Optional exact window ID owned by this app. Omit for its focused/main window.
    window_id: Option<u32>,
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
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action. Exactly one of this or app is required.
    observation_id: Option<String>,
    /// Exact app name, bundle identifier, or decimal pid for an app-menu shortcut. Exactly one of this or observation_id is required.
    app: Option<String>,
    /// One key/chord; app-menu shortcuts may also use a space-separated multi-stroke chord.
    key: String,
    /// Optional hold duration from 0 through 10000 ms; valid only with observation_id.
    duration_ms: Option<u64>,
    /// Explicit foreground route with observation_id. Omit for background; `lease` is the only accepted value.
    foreground: Option<RustForegroundRoute>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustForegroundRoute {
    Lease,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustPointerRoute {
    Auto,
    Pid,
    Skylight,
    SkylightPrimer,
}

impl From<RustPointerRoute> for PointerRouteRequest {
    fn from(value: RustPointerRoute) -> Self {
        match value {
            RustPointerRoute::Auto => Self::Auto,
            RustPointerRoute::Pid => Self::Pid,
            RustPointerRoute::Skylight => Self::Skylight,
            RustPointerRoute::SkylightPrimer => Self::SkylightPrimer,
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustPointerButton {
    Left,
    Right,
    Middle,
}

impl From<RustPointerButton> for PointerButton {
    fn from(value: RustPointerButton) -> Self {
        match value {
            RustPointerButton::Left => Self::Left,
            RustPointerButton::Right => Self::Right,
            RustPointerButton::Middle => Self::Middle,
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustClickParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Element id from the same observation; this checkpoint clicks its finite center.
    element_id: String,
    /// Left, right or middle button. Defaults to left.
    button: Option<RustPointerButton>,
    /// Click count from 1 through 3. Defaults to 1.
    count: Option<u8>,
    /// Hold duration from 0 through 10000 ms.
    duration_ms: Option<u64>,
    /// Diagnostic per-process route. Defaults to auto.
    pointer_route: Option<RustPointerRoute>,
    /// Explicit foreground session route. Omit for background; `lease` is the only value.
    foreground: Option<RustForegroundRoute>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustMovePointerParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Element id from the same observation; this checkpoint moves to its finite center.
    element_id: String,
    /// Optional dwell duration from 0 through 10000 ms.
    duration_ms: Option<u64>,
    /// Diagnostic per-process route. Defaults to auto.
    pointer_route: Option<RustPointerRoute>,
    /// Explicit foreground session route. Omit for background; `lease` is the only value.
    foreground: Option<RustForegroundRoute>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

impl From<RustScrollDirection> for ScrollDirection {
    fn from(value: RustScrollDirection) -> Self {
        match value {
            RustScrollDirection::Up => Self::Up,
            RustScrollDirection::Down => Self::Down,
            RustScrollDirection::Left => Self::Left,
            RustScrollDirection::Right => Self::Right,
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustScrollParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Element id from the same observation; the wheel is routed through its finite center.
    element_id: String,
    /// Requested content direction: up, down, left or right.
    direction: RustScrollDirection,
    /// Pixel-wheel magnitude from 1 through 3000. Defaults to 300.
    amount: Option<u32>,
    /// Diagnostic per-process route. Defaults to auto.
    pointer_route: Option<RustPointerRoute>,
    /// Explicit foreground session route. Omit for background; `lease` is the only value.
    foreground: Option<RustForegroundRoute>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustDragPoint {
    /// Global display x coordinate from the same observed app state.
    x: f64,
    /// Global display y coordinate from the same observed app state.
    y: f64,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustDragParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Two through twenty screen points; all must remain inside one revalidated observed window.
    points: Vec<RustDragPoint>,
    /// Diagnostic per-process route. Defaults to auto.
    pointer_route: Option<RustPointerRoute>,
    /// Explicit foreground session route. Omit for background; `lease` is the only value.
    foreground: Option<RustForegroundRoute>,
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

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustTypeTextMode {
    Insert,
    Replace,
}

impl From<RustTypeTextMode> for TypeTextMode {
    fn from(value: RustTypeTextMode) -> Self {
        match value {
            RustTypeTextMode::Insert => Self::Insert,
            RustTypeTextMode::Replace => Self::Replace,
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustTextRoute {
    Auto,
    Accessibility,
    Keys,
    Value,
}

impl From<RustTextRoute> for TextRoute {
    fn from(value: RustTextRoute) -> Self {
        match value {
            RustTextRoute::Auto => Self::Auto,
            RustTextRoute::Accessibility => Self::Accessibility,
            RustTextRoute::Keys => Self::Keys,
            RustTextRoute::Value => Self::Value,
        }
    }
}

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustTypeTextParams {
    /// One-use UUID returned by mcu_rust_observe or a successful Rust action.
    observation_id: String,
    /// Non-empty text, at most 100000 UTF-16 units. Tab, CR and LF are the only accepted controls.
    text: String,
    /// Insert into the focused field or replace its whole value. Defaults to insert.
    mode: Option<RustTypeTextMode>,
    /// Allow replacing non-empty prior text. Defaults to false.
    overwrite: Option<bool>,
    /// Suspend only the target app's substitution preferences for this edit. Defaults to false.
    /// The independent owner restores exact prior values; readback still decides verification.
    disable_substitutions: Option<bool>,
    /// Auto, Accessibility insertion, physical keys, or whole-value route. Defaults to auto.
    text_route: Option<RustTextRoute>,
    /// Optional observed element id that must still be focused.
    expected_element_id: Option<String>,
    /// Explicit foreground key route. Omit for background; `lease` is the only accepted value.
    foreground: Option<RustForegroundRoute>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustOperatorStatusParams {
    /// Optional consent key (normally a bundle id) to check for this server session.
    target_key: Option<String>,
    /// Optional operation label to check against the app-owned foreground policy.
    foreground_operation: Option<String>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
struct RustTurnEndedParams {}

// The migration catalog and runtime are split into cohesive fragments to stay reviewable.
include!("migration_status.inc.rs");
include!("observe_presentation.inc.rs");
include!("observe_blockers.inc.rs");
include!("blocker_router.inc.rs");
include!("permissions_router.inc.rs");
include!("menu_router.inc.rs");
include!("tools.inc.rs");
include!("scroll_router.inc.rs");
include!("drag_router.inc.rs");
include!("read_tools.inc.rs");
include!("display_capture_router.inc.rs");
include!("operator_tools.inc.rs");
include!("key_tools.inc.rs");
include!("type_text_router.inc.rs");
include!("pointer_tools.inc.rs");
include!("workflow_router.inc.rs");
include!("runtime.inc.rs");
include!("cancellation.inc.rs");
include!("recording_tools.inc.rs");
include!("correlation.inc.rs");

impl MigrationServer {
    fn tool_router() -> rmcp::handler::server::router::tool::ToolRouter<Self> {
        Self::main_tool_router()
            + Self::scroll_tool_router()
            + Self::drag_tool_router()
            + Self::type_text_tool_router()
            + Self::blocker_tool_router()
            + Self::workflow_tool_router()
            + Self::display_capture_tool_router()
            + Self::recording_tool_router()
            + Self::permissions_tool_router()
            + Self::menu_tool_router()
    }
}

#[tool_handler]
impl ServerHandler for MigrationServer {
    async fn call_tool(
        &self,
        request: rmcp::model::CallToolRequestParams,
        context: rmcp::service::RequestContext<rmcp::RoleServer>,
    ) -> Result<rmcp::model::CallToolResponse, rmcp::ErrorData> {
        let trace = request
            .meta
            .as_ref()
            .and_then(|meta| meta.get(mcu_telemetry::TRACE_META_KEY))
            .and_then(mcu_telemetry::trace_from_metadata)
            .map(|trace| trace.child())
            .unwrap_or_else(|| TraceContext::root().with_benchmark_env());
        let call = rmcp::handler::server::tool::ToolCallContext::new(self, request, context);
        REQUEST_TRACE
            .scope(trace, Self::tool_router().call(call))
            .await
    }
}
