//! Typed native engine boundary shared by the future GPUI app and external transports.
//!
//! Permission probes never request a grant and app discovery never activates an application. The
//! first migration mutation is a deliberately narrow, observation-gated AXPress; every broader
//! input, consent and uncertain-outcome contract remains owned by Swift until its own E2E gate.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{SafeLabel, Telemetry};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

mod transport;
pub use transport::{DEFAULT_ENGINE_FRAME_BYTES, EngineSocketClient, EngineSocketHost};
mod operator;
pub use operator::{OperatorCommand, OperatorStatus, StoppedTargetStatus};
mod focus;
pub use focus::{FocusGuardEvent, FocusGuardStatus, FocusTargetStatus};
mod foreground;
pub use foreground::{ForegroundMode, ForegroundPolicyStatus};

const DEFAULT_OBSERVATION_TTL: Duration = Duration::from_secs(60);
const MAX_ACTIVE_OBSERVATIONS: usize = 64;
const MAX_RETIRED_OBSERVATIONS: usize = 256;
const OBSERVATION_BUDGET: Duration = Duration::from_secs(15);
const VALIDATION_BUDGET: Duration = Duration::from_secs(3);
const AX_READ_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone, Debug)]
pub struct RequestControl {
    cancelled: Arc<AtomicBool>,
    deadline: Option<Instant>,
    session_id: Arc<str>,
}

impl RequestControl {
    pub fn unbounded() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from("embedded"),
        }
    }

    pub fn for_session(session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: None,
            session_id: Arc::from(session_id.into()),
        }
    }

    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from("embedded"),
        }
    }

    pub fn with_timeout_for_session(timeout: Duration, session_id: impl Into<String>) -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            deadline: Some(Instant::now() + timeout),
            session_id: Arc::from(session_id.into()),
        }
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn remaining(&self) -> Option<Duration> {
        self.deadline
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
    }

    fn check_before_dispatch(&self) -> Result<(), EngineError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(EngineError::CancelledBeforeDispatch);
        }
        if self
            .remaining()
            .is_some_and(|remaining| remaining.is_zero())
        {
            return Err(EngineError::TimeoutBeforeDispatch);
        }
        Ok(())
    }

    fn check_after_dispatch(&self) -> Result<(), EngineError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(EngineError::CancelledAfterDispatch);
        }
        if self
            .remaining()
            .is_some_and(|remaining| remaining.is_zero())
        {
            return Err(EngineError::TimeoutAfterDispatch);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method")]
pub enum EngineRequest {
    Snapshot,
    Permissions,
    Applications,
    Observe(ObserveOptions),
    Capture(CaptureOptions),
    Press(PressOptions),
    PressKey(PressKeyOptions),
    Click(ClickOptions),
    MovePointer(MovePointerOptions),
    Scroll(ScrollOptions),
    Drag(DragOptions),
    AxAction(AxActionOptions),
    SetValue(SetValueOptions),
    SelectText(SelectTextOptions),
    InsertText(InsertTextOptions),
    OperatorStatus {
        session_id: String,
        target_key: Option<String>,
    },
    TurnEnded {
        session_id: String,
    },
    AuthorizeForeground {
        session_id: String,
        operation: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method", content = "data")]
pub enum EngineResponse {
    Snapshot(EngineSnapshot),
    Permissions(Permissions),
    Applications(ApplicationSnapshot),
    Observe(Observation),
    Capture(ScreenCapture),
    Press(ActionResult),
    PressKey(ActionResult),
    Click(ActionResult),
    MovePointer(ActionResult),
    Scroll(ActionResult),
    Drag(ActionResult),
    AxAction(ActionResult),
    SetValue(ActionResult),
    SelectText(ActionResult),
    InsertText(ActionResult),
    OperatorStatus(OperatorStatus),
    TurnEnded(OperatorStatus),
    ForegroundAuthorization(ForegroundPolicyStatus),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub runtime: String,
    pub phase: String,
    pub platform: PlatformCapabilities,
    pub permissions: Permissions,
    pub applications: ApplicationSnapshot,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub os: String,
    pub architecture: String,
    pub os_version: String,
    pub accessibility_api: bool,
    pub screen_capture_api: bool,
    pub gpui_shell: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub accessibility: bool,
    pub screen_recording: bool,
    /// Permission reads in this phase are passive and never raise a system prompt.
    pub passive: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationSnapshot {
    pub frontmost: Option<RunningApplication>,
    pub running: Vec<RunningApplication>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApplication {
    pub pid: i32,
    pub name: String,
    pub bundle_id: Option<String>,
    pub active: bool,
    pub activation_policy: ActivationPolicy,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum AppTarget {
    Frontmost,
    Pid { pid: i32 },
    Query { query: String },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveOptions {
    pub target: AppTarget,
    pub limit: usize,
    pub max_depth: usize,
    pub include_blockers: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOptions {
    pub target: AppTarget,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressOptions {
    pub observation_id: String,
    pub element_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressKeyOptions {
    #[serde(default)]
    pub observation_id: Option<String>,
    #[serde(default)]
    pub target: Option<AppTarget>,
    pub key: String,
    pub duration_ms: u64,
    #[serde(default)]
    pub delivery: KeyDelivery,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyDelivery {
    #[default]
    Background,
    ForegroundLease,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyRoute {
    BackgroundEvent,
    ForegroundSession,
    Menu,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerRouteRequest {
    #[default]
    Auto,
    Pid,
    Skylight,
    SkylightPrimer,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerButton {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClickOptions {
    pub observation_id: String,
    pub element_id: String,
    pub button: PointerButton,
    pub count: u8,
    pub duration_ms: u64,
    #[serde(default)]
    pub pointer_route: PointerRouteRequest,
    #[serde(default)]
    pub delivery: KeyDelivery,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MovePointerOptions {
    pub observation_id: String,
    pub element_id: String,
    pub duration_ms: u64,
    #[serde(default)]
    pub pointer_route: PointerRouteRequest,
    #[serde(default)]
    pub delivery: KeyDelivery,
}

include!("scroll_types.inc.rs");
include!("drag_types.inc.rs");

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerRoute {
    Pid,
    Skylight,
    SkylightPrimer,
    ForegroundSession,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PointerAppKind {
    Appkit,
    Chromium,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointerPoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointerRouteResult {
    pub route: PointerRoute,
    pub app_kind: PointerAppKind,
    pub requested_route: PointerRouteRequest,
    pub skylight_available: bool,
    pub skylight_aliases_core_graphics: bool,
    pub primer_sent: bool,
    pub window_id: u32,
    pub point: PointerPoint,
    pub hardware_pointer_moved: bool,
    pub synthetic_focus: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_pointer: Option<PointerPoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer_restored: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub button_released: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyRouteResult {
    pub route: KeyRoute,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub menu_path: Option<Vec<String>>,
    pub target_was_background: bool,
    pub frontmost_changed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxActionOptions {
    pub observation_id: String,
    pub element_id: String,
    pub action: ObservedAction,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetValueOptions {
    pub observation_id: String,
    pub element_id: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectTextOptions {
    pub observation_id: String,
    pub element_id: String,
    pub text: String,
    pub prefix: Option<String>,
    pub suffix: Option<String>,
    pub selection: TextSelection,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsertTextOptions {
    pub observation_id: String,
    pub element_id: String,
    pub text: String,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextSelection {
    Text,
    CursorBefore,
    CursorAfter,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObservedAction {
    Press,
    Increment,
    Decrement,
}

impl ObservedAction {
    fn ax_name(self) -> &'static str {
        match self {
            Self::Press => "AXPress",
            Self::Increment => "AXIncrement",
            Self::Decrement => "AXDecrement",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenCapture {
    pub app: RunningApplication,
    pub window_id: u32,
    pub frame: ElementFrame,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub png: Vec<u8>,
    pub elapsed_ms: f64,
}

impl ObserveOptions {
    pub fn bounded(target: AppTarget, limit: usize, max_depth: usize) -> Self {
        Self {
            target,
            limit: limit.clamp(1, 2_000),
            max_depth: max_depth.clamp(1, 32),
            include_blockers: false,
        }
    }

    pub fn with_blockers(mut self, include_blockers: bool) -> Self {
        self.include_blockers = include_blockers;
        self
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub observation_id: String,
    pub observed_at: String,
    pub expires_in_ms: u64,
    pub app: RunningApplication,
    pub intervention: InterventionStatus,
    pub elements: Vec<ObservedElement>,
    pub windows: Vec<ObservedWindow>,
    pub truncated: bool,
    pub elapsed_ms: f64,
    pub content_policy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_unresponsive: Option<AppUnresponsiveStatus>,
    pub truncated_by_time: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_accessibility: Option<WebAccessibilityStatus>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedWindow {
    pub window_id: u32,
    pub title: String,
    pub bounds: WindowBounds,
    pub on_screen: bool,
    #[serde(rename = "match")]
    pub match_strategy: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct WindowBounds {
    #[serde(rename = "X")]
    pub x: f64,
    #[serde(rename = "Y")]
    pub y: f64,
    #[serde(rename = "Width")]
    pub width: f64,
    #[serde(rename = "Height")]
    pub height: f64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebAccessibilityStatus {
    pub manual_accessibility: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enhanced_user_interface: Option<String>,
    pub requested_once: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUnresponsiveStatus {
    pub timed_out_reads: u8,
    pub stopped: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterventionStatus {
    pub pid: i32,
    pub available: bool,
    pub generation: String,
    pub requires_requery: bool,
    pub quiet_remaining_ms: u64,
    pub last_source: String,
}

impl InterventionStatus {
    fn unavailable(pid: i32) -> Self {
        Self {
            pid,
            available: false,
            generation: String::new(),
            requires_requery: true,
            quiet_remaining_ms: 0,
            last_source: "monitor_unavailable".to_string(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedElement {
    pub id: String,
    #[serde(skip)]
    pub identity_hash: u64,
    pub depth: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub role: Option<String>,
    pub subrole: Option<String>,
    pub title: Option<String>,
    /// Static label text, kept separately for compact model formatting.
    pub text: Option<String>,
    /// Scalar AXValue. Secure fields are always `[REDACTED]` without reading AXValue.
    pub value: Option<String>,
    pub secure: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modal: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settable: Option<bool>,
    pub actions: Vec<String>,
    pub selected_text_range: Option<TextRange>,
    pub description: Option<String>,
    pub identifier: Option<String>,
    pub enabled: Option<bool>,
    pub focused: Option<bool>,
    pub child_count: usize,
    pub frame: Option<ElementFrame>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRange {
    pub location: usize,
    pub length: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElementFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub app: RunningApplication,
    pub element_id: String,
    pub action: String,
    pub dispatched: bool,
    pub requires_observation: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elements: Option<Vec<ObservedElement>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intervention: Option<InterventionStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub foreground_lease: Option<ForegroundLeaseResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_route: Option<KeyRouteResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer_route: Option<PointerRouteResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll: Option<ScrollResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drag: Option<DragResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<ActionEffect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_read_error: Option<String>,
    pub elapsed_ms: f64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundLeaseResult {
    pub target_pid: i32,
    pub previous_pid: Option<i32>,
    pub activated: bool,
    pub activation_method: String,
    pub restored: bool,
    pub restore_method: String,
    pub previous_window_captured: bool,
    pub key_window_restored: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionEffect {
    pub kind: ActionEffectKind,
    pub changed_elements: usize,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionEffectKind {
    Changed,
    Unchanged,
}

// Cohesive implementation fragments stay below the repository's authored-file token ceiling while
// sharing this crate's typed boundary. They are include fragments, not separate public APIs.
include!("store.inc.rs");
include!("service_trait.inc.rs");
include!("service.inc.rs");
include!("service_observation.inc.rs");
include!("service_keys.inc.rs");
include!("service_pointer.inc.rs");

#[cfg(target_os = "macos")]
mod intervention {
    include!("native_intervention.inc.rs");
}

#[cfg(not(target_os = "macos"))]
mod intervention {
    include!("unsupported_intervention.inc.rs");
}

#[cfg(target_os = "macos")]
mod native {
    include!("native_base.inc.rs");
    include!("native_keys.inc.rs");
    include!("native_menus.inc.rs");
    include!("native_pointer.inc.rs");
    include!("native_pointer_routes.inc.rs");
    include!("native_scroll.inc.rs");
    include!("native_scroll_effect.inc.rs");
    include!("native_drag.inc.rs");
    include!("native_drag_effect.inc.rs");
    include!("native_actions.inc.rs");
    include!("native_capture.inc.rs");
    include!("native_policy.inc.rs");
    include!("native_read_budget.inc.rs");
    include!("native_chromium_accessibility.inc.rs");
    include!("native_observation.inc.rs");
}

include!("unsupported.inc.rs");
