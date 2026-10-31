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

mod action_lock;
mod structured;
pub use structured::StructuredOptions;
mod transport;
pub use transport::{DEFAULT_ENGINE_FRAME_BYTES, EngineSocketClient, EngineSocketHost};
pub fn default_engine_socket() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
        .join("Library/Caches/macos-computer-use/rust-engine/control.sock")
}
pub fn engine_socket_identity(path: &std::path::Path) -> Result<String, EngineError> {
    #[cfg(unix)]
    {
        use std::{
            hash::{Hash, Hasher},
            os::unix::fs::{FileTypeExt, MetadataExt},
        };
        let path = path
            .canonicalize()
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let metadata = path
            .metadata()
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        if !metadata.file_type().is_socket() {
            return Err(EngineError::Transport(
                "engine endpoint is not a socket".into(),
            ));
        }
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        path.hash(&mut hash);
        (metadata.dev(), metadata.ino()).hash(&mut hash);
        Ok(format!("engine-{:016x}", hash.finish()))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err(EngineError::UnsupportedPlatform)
    }
}
pub fn interface_settings_domain() -> String {
    native::settings_domain()
}
pub fn refresh_interface_settings() -> Result<(), EngineError> {
    native::browser_blocked_sites().map(|_| ())
}
mod presentation;
pub use presentation::{ActivityEntry, now_ms};
mod operator;
pub use operator::{OperatorCommand, OperatorStatus, StoppedTargetStatus};
mod focus;
pub use focus::{FocusGuardEvent, FocusGuardStatus, FocusTargetStatus};
mod foreground;
pub use foreground::{ForegroundMode, ForegroundPolicyStatus};
mod blockers;
mod browser_policy;
mod clipboard;
mod clipboard_types;
mod clipboard_process;
pub use clipboard_process::{clipboard_child, clipboard_runtime_status};
pub use clipboard_types::{ClipboardEntry, ClipboardItem, ClipboardOperation, ClipboardOptions, ClipboardResult};
#[cfg(target_os = "macos")]
mod native_clipboard;
mod compatibility_input;
mod compatibility_wait;
pub use compatibility_wait::{CompatibilityWaitOptions, CompatibilityWaitCondition, CompatibilityWaitResult, WaitMatch, WaitMode};
pub use compatibility_input::{CompatibilityActionOptions, CompatibilityOperation, InputTarget, PasteFormat, PasteResult, BackgroundModifier};
mod pasteboard_lease;
pub use pasteboard_lease::clipboard_lease_child;
pub use blockers::{Blocker, BlockerOptions, BlockerScanStatus, BlockerSnapshot};
pub use browser_policy::BrowserPolicy;
mod windows;
pub use windows::{ObservedWindow, WindowBounds};
mod system;
pub use system::{
    SystemAction, SystemActionOptions, SystemActionResult, SystemDisplay, SystemReadOptions,
    SystemSnapshot, SystemWindow,
};
mod observation;
pub use observation::{AppUnresponsiveStatus, Observation, ObserveOptions, WebAccessibilityStatus};
mod distractions;
pub use distractions::Distraction;
mod capture;
mod perception;
mod perception_state;
#[cfg(target_os = "macos")]
mod perception_native;
pub use perception::{ImageOptions, ImageSize, TextReadOptions, MarkOptions, PerceptionOptions, ZoomOptions, PerceptionImage, OcrWord, OcrLine, OcrResult, OcrCaptureGeometry, VisualMark, MarksResult, PerceptionResult};
mod recording;
pub use recording::{RecordingOptions, RecordingStatus};
mod capture_consent;
mod capture_operator;
pub use capture_operator::{CapturePrivacySetting,CaptureLifecycleStatus};
pub mod substitutions;
pub use capture::{CaptureDisplay, CaptureOptions, ScreenCapture};
mod display_capture;
pub use capture_consent::{
    AutomationPromptDefault, CaptureConsentOutcome, CaptureConsentStatus, CapturePromptState, CaptureUserChoice, Permissions,
};
pub use display_capture::{DisplayCapture, DisplayCaptureOptions, DisplayCaptureWindow};

const DEFAULT_OBSERVATION_TTL: Duration = Duration::from_secs(60);
const MAX_ACTIVE_OBSERVATIONS: usize = 64;
const MAX_RETIRED_OBSERVATIONS: usize = 256;
const OBSERVATION_BUDGET: Duration = Duration::from_secs(15);
const VALIDATION_BUDGET: Duration = Duration::from_secs(3);
const AX_READ_TIMEOUT: Duration = Duration::from_secs(1);

include!("request_control.inc.rs");

include!("service_protocol.inc.rs");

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

include!("text_types.inc.rs");
include!("menu_types.inc.rs");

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
    /// Full string AXValue fingerprint retained only inside the process. Public value is capped.
    #[serde(skip)]
    pub value_fingerprint: Option<u64>,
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
    pub typing: Option<TypingResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paste: Option<PasteResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub substitutions: Option<substitutions::SubstitutionReport>,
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
    pub settle_ms: u64,
    pub settled: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionEffectKind {
    Changed,
    Unchanged,
}

// Cohesive implementation fragments stay below the repository's authored-file token ceiling while
// sharing this crate's typed boundary. They are include fragments, not separate public APIs.
include!("store.inc.rs");
include!("workflow_types.inc.rs");
include!("engine_error.inc.rs");
include!("store_effect.inc.rs");
include!("service_trait.inc.rs");
include!("service_public.inc.rs");
include!("service_state.inc.rs");
include!("service_system.inc.rs");
include!("service.inc.rs");
include!("service_type_text.inc.rs");
include!("service_telemetry.inc.rs");
include!("service_outcome.inc.rs");
include!("service_metadata.inc.rs");
include!("service_observation.inc.rs");
include!("service_display_capture.inc.rs");
include!("service_perception.inc.rs");
include!("service_perception_display.inc.rs");
include!("service_successor_worker.inc.rs");
include!("service_distractions.inc.rs");
include!("service_blockers.inc.rs");
include!("service_keys.inc.rs");
include!("service_menus.inc.rs");
include!("service_pointer.inc.rs");
include!("service_compatibility_input.inc.rs");
include!("service_rich_paste.inc.rs");
include!("service_compatibility_wait.inc.rs");
include!("service_waits.inc.rs");
include!("service_workflows.inc.rs");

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
    include!("native_system_reads.inc.rs");
    include!("native_structured.inc.rs");
    include!("native_structured_prompt.inc.rs");
    include!("native_system_launch.inc.rs");
    include!("native_system_actions.inc.rs");
    include!("native_system_window_states.inc.rs");
    include!("native_keys.inc.rs");
    include!("native_menus.inc.rs");
    include!("native_menu_reads.inc.rs");
    include!("native_menu_commands.inc.rs");
    include!("native_pointer.inc.rs");
    include!("native_pointer_target.inc.rs");
    include!("native_input_status.inc.rs");
    include!("native_pointer_routes.inc.rs");
    include!("native_coordinate_pointer.inc.rs");
    include!("native_click_modifiers.inc.rs");
    include!("native_scroll.inc.rs");
    include!("native_scroll_effect.inc.rs");
    include!("native_drag.inc.rs");
    include!("native_drag_effect.inc.rs");
    include!("native_actions.inc.rs");
    include!("native_type_text.inc.rs");
    include!("native_rich_paste.inc.rs");
    include!("native_type_text_routes.inc.rs");
    include!("native_type_text_key_plan.inc.rs");
    include!("native_type_text_key_focus.inc.rs");
    include!("native_type_text_key_recheck.inc.rs");
    include!("native_type_text_key_dispatch.inc.rs");
    include!("native_type_text_keys.inc.rs");
    include!("native_type_text_key_flow.inc.rs");
    include!("native_type_text_reads.inc.rs");
    include!("native_capture.inc.rs");
    include!("native_display_capture.inc.rs");
    include!("native_display_selection.inc.rs");
    include!("native_display_composition.inc.rs");
    include!("native_sck_capture.inc.rs");
    include!("native_capture_privacy.inc.rs");
    include!("native_perception_policy.inc.rs");
    include!("native_capture_consent.inc.rs");
    include!("native_capture_operator.inc.rs");
    include!("native_recording_policy.inc.rs");
    include!("native_capture_confirmation_probe.inc.rs");
    include!("native_policy.inc.rs");
    include!("native_browser_policy.inc.rs");
    include!("native_blockers.inc.rs");
    include!("native_distractions.inc.rs");
    include!("native_settings_blockers.inc.rs");
    include!("native_read_budget.inc.rs");
    include!("native_chromium_accessibility.inc.rs");
    include!("native_observation.inc.rs");
    include!("native_wait_observer.inc.rs");
    include!("native_wait_workspace.inc.rs");
}

include!("unsupported.inc.rs");
