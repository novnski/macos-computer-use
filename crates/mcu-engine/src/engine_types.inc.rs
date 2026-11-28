// Shared public native request/result data types; included at the crate boundary.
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

include!("set_value_contract.inc.rs");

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
include!("ax_primitive_types.inc.rs");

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
    /// Blocker scans only: the titles of a window's or sheet's default and cancel buttons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_button: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_button: Option<String>,
    /// Blocker scans only: another process that draws this element (a remote view, such as the
    /// open and save panel service).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_owner: Option<RemoteOwner>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteOwner {
    pub pid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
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

impl ElementFrame {
    pub(crate) fn center(self) -> [f64; 2] {
        [self.x + self.width / 2.0, self.y + self.height / 2.0]
    }

    /// AX hit testing includes points on either edge. Pixel-buffer bounds are separate.
    pub(crate) fn contains_point(self, point: [f64; 2]) -> bool {
        point[0] >= self.x && point[0] <= self.x + self.width
            && point[1] >= self.y && point[1] <= self.y + self.height
    }

    /// Screen-space overlap uses strict comparisons. Callers validate extents as required.
    pub(crate) fn intersects(self, other: Self) -> bool {
        self.x < other.x + other.width && other.x < self.x + self.width
            && self.y < other.y + other.height && other.y < self.y + self.height
    }
}

/// AXPress timed out after its request was attempted. This reports no verified effect.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LateAction {
    pub action: String,
    pub ax_error: i32,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    #[serde(default)]
    pub authority_mode: ObservationAuthorityMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub focus_guard_events: Vec<serde_json::Value>,
    pub app: RunningApplication,
    pub element_id: String,
    pub action: String,
    pub dispatched: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub late_action: Option<LateAction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay: Option<bool>,
    pub requires_observation: bool,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hover: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scroll: Option<ScrollResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slider: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ax_scroll: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_menu: Option<serde_json::Value>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub difference: Option<serde_json::Value>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_key_window_id: Option<u32>,
    pub key_window_restored: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_diagnostic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_restored: Option<bool>,
    /// Each restoration item reported separately (lease-video.md); a missing item is reported
    /// as missing or unconfirmed, never as restored.
    #[serde(default)]
    pub window_restore: String,
    #[serde(default)]
    pub element_restore: String,
    #[serde(default)]
    pub pointer_restore: String,
    /// Activation to restore.
    #[serde(default)]
    pub foreground_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionEffect {
    pub kind: ActionEffectKind,
    pub changed_elements: usize,
    pub settle_ms: u64,
    pub settled: bool,
    /// Every changed row is in the title bar. The compact contract effect consumes this.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub titlebar_churn: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionEffectKind {
    Changed,
    Unchanged,
}
