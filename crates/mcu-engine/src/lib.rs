//! Typed native engine boundary shared by the future GPUI app and external transports.
//!
//! Permission probes never request a grant and app discovery never activates an application. The
//! first migration mutation is a deliberately narrow, observation-gated AXPress; every broader
//! input, consent and uncertain-outcome contract remains owned by Swift until its own E2E gate.

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{SafeLabel, Telemetry};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

const DEFAULT_OBSERVATION_TTL: Duration = Duration::from_secs(60);
const MAX_ACTIVE_OBSERVATIONS: usize = 64;
const MAX_RETIRED_OBSERVATIONS: usize = 256;
const OBSERVATION_BUDGET: Duration = Duration::from_secs(15);
const VALIDATION_BUDGET: Duration = Duration::from_secs(3);
const AX_READ_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method")]
pub enum EngineRequest {
    Snapshot,
    Permissions,
    Applications,
    Observe(ObserveOptions),
    Capture(CaptureOptions),
    Press(PressOptions),
    AxAction(AxActionOptions),
    SetValue(SetValueOptions),
    SelectText(SelectTextOptions),
    InsertText(InsertTextOptions),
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
    AxAction(ActionResult),
    SetValue(ActionResult),
    SelectText(ActionResult),
    InsertText(ActionResult),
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
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub observation_id: String,
    pub expires_in_ms: u64,
    pub app: RunningApplication,
    pub elements: Vec<ObservedElement>,
    pub truncated: bool,
    pub elapsed_ms: f64,
    pub content_policy: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedElement {
    pub id: String,
    pub depth: usize,
    pub role: Option<String>,
    pub subrole: Option<String>,
    pub title: Option<String>,
    /// Static label text, kept separately for compact model formatting.
    pub text: Option<String>,
    /// Scalar AXValue. Secure fields are always `[REDACTED]` without reading AXValue.
    pub value: Option<String>,
    pub secure: bool,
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
    pub effect: Option<ActionEffect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub post_read_error: Option<String>,
    pub elapsed_ms: f64,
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

#[derive(Clone)]
struct StoredObservation {
    created: Instant,
    app: RunningApplication,
    options: ObserveOptions,
    elements: Vec<ObservedElement>,
}

struct ObservationStore {
    ttl: Duration,
    active: HashMap<String, StoredObservation>,
    active_order: VecDeque<String>,
    retired: HashMap<String, Instant>,
    retired_order: VecDeque<String>,
}

impl ObservationStore {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            active: HashMap::new(),
            active_order: VecDeque::new(),
            retired: HashMap::new(),
            retired_order: VecDeque::new(),
        }
    }

    fn insert(&mut self, id: String, observation: &Observation, options: ObserveOptions) {
        self.prune();
        let pid = observation.app.pid;
        let replaced = self
            .active
            .iter()
            .filter_map(|(key, value)| (value.app.pid == pid).then_some(key.clone()))
            .collect::<Vec<_>>();
        for old in replaced {
            self.retire(&old);
        }
        while self.active.len() >= MAX_ACTIVE_OBSERVATIONS {
            let Some(oldest) = self.active_order.pop_front() else {
                break;
            };
            self.retire(&oldest);
        }
        self.active_order.push_back(id.clone());
        self.active.insert(
            id,
            StoredObservation {
                created: Instant::now(),
                app: observation.app.clone(),
                options,
                elements: observation.elements.clone(),
            },
        );
    }

    fn get(&mut self, id: &str) -> Result<StoredObservation, EngineError> {
        self.prune();
        self.active
            .get(id)
            .cloned()
            .ok_or(EngineError::StaleObservation)
    }

    fn consume(&mut self, id: &str) -> bool {
        self.prune();
        if self.active.contains_key(id) {
            self.retire(id);
            true
        } else {
            false
        }
    }

    fn prune(&mut self) {
        let now = Instant::now();
        let expired = self
            .active
            .iter()
            .filter_map(|(id, value)| {
                (now.saturating_duration_since(value.created) >= self.ttl).then_some(id.clone())
            })
            .collect::<Vec<_>>();
        for id in expired {
            self.retire(&id);
        }
        while self.retired.len() > MAX_RETIRED_OBSERVATIONS {
            let Some(oldest) = self.retired_order.pop_front() else {
                break;
            };
            self.retired.remove(&oldest);
        }
    }

    fn retire(&mut self, id: &str) {
        if self.active.remove(id).is_some() {
            self.active_order.retain(|entry| entry != id);
            self.retired.insert(id.to_string(), Instant::now());
            self.retired_order.push_back(id.to_string());
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivationPolicy {
    Regular,
    Accessory,
}

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("native engine is available only on macOS")]
    UnsupportedPlatform,
    #[error("native application discovery failed: {0}")]
    ApplicationDiscovery(String),
    #[error("target application was not found")]
    ApplicationNotFound,
    #[error("target application is ambiguous ({0} matches)")]
    ApplicationAmbiguous(usize),
    #[error(
        "security_dialog_protected: target is protected system UI ({0}); nothing was read or sent"
    )]
    ProtectedTarget(String),
    #[error(
        "worker_ui_protected: the computer-use process cannot target itself; nothing was read or sent"
    )]
    WorkerTarget,
    #[error(
        "consent_denied: the target is on the user's explicit Blocked Apps list; nothing was read or sent"
    )]
    UserBlocked,
    #[error("Accessibility permission is not allowed; no prompt was shown")]
    AccessibilityNotAllowed,
    #[error("Accessibility read failed: {0}")]
    AccessibilityRead(String),
    #[error("Screen Recording permission is not allowed; no prompt was shown")]
    ScreenRecordingNotAllowed,
    #[error("no on-screen CoreGraphics window matched the target app")]
    WindowNotFound,
    #[error("window capture failed: {0}")]
    Capture(String),
    #[error(
        "stale_observation: the observation expired, was replaced, or was already used; nothing was sent"
    )]
    StaleObservation,
    #[error("element_not_observed: the element was not part of this observation; nothing was sent")]
    ElementNotObserved,
    #[error(
        "element_changed: the element's current role, identifier, title, or frame differs from the observation; nothing was sent"
    )]
    ElementChanged,
    #[error(
        "element_identity_unavailable: guarded actions require a frame and an identifier, title, or description; nothing was sent"
    )]
    ElementIdentityUnavailable,
    #[error("element_disabled: the observed element is currently disabled; nothing was sent")]
    ElementDisabled,
    #[error(
        "unsupported_action: the observed element does not currently expose {0}; nothing was sent"
    )]
    ActionUnsupported(String),
    #[error(
        "action_preparation_failed: native action timeout setup failed ({0}); nothing was sent"
    )]
    ActionPreparation(String),
    #[error("invalid_input: {0}; nothing was sent")]
    InvalidInput(String),
    #[error("secure_field: secure text controls cannot be modified; nothing was sent")]
    SecureField,
    #[error(
        "unsupported_value_target: only settable text fields and text areas are supported; nothing was sent"
    )]
    ValueTargetUnsupported,
    #[error("text_not_found: the exact text and supplied context were not found; nothing was sent")]
    TextNotFound,
    #[error(
        "ambiguous_text: the exact text and supplied context matched more than once; nothing was sent"
    )]
    AmbiguousText,
    #[error(
        "accessibility_action_outcome_unknown: the observed action was dispatched but macOS returned {0}; do not replay it, observe again"
    )]
    AccessibilityActionOutcomeUnknown(String),
}

impl EngineError {
    fn code(&self) -> &'static str {
        match self {
            Self::UnsupportedPlatform => "unsupported_platform",
            Self::ApplicationDiscovery(_) => "application_discovery_failed",
            Self::ApplicationNotFound => "application_not_found",
            Self::ApplicationAmbiguous(_) => "application_ambiguous",
            Self::ProtectedTarget(_) => "security_dialog_protected",
            Self::WorkerTarget => "worker_ui_protected",
            Self::UserBlocked => "consent_denied",
            Self::AccessibilityNotAllowed => "accessibility_not_allowed",
            Self::AccessibilityRead(_) => "accessibility_read_failed",
            Self::ScreenRecordingNotAllowed => "screen_recording_not_allowed",
            Self::WindowNotFound => "window_not_found",
            Self::Capture(_) => "capture_failed",
            Self::StaleObservation => "stale_observation",
            Self::ElementNotObserved => "element_not_observed",
            Self::ElementChanged => "element_changed",
            Self::ElementIdentityUnavailable => "element_identity_unavailable",
            Self::ElementDisabled => "element_disabled",
            Self::ActionUnsupported(_) => "unsupported_action",
            Self::ActionPreparation(_) => "action_preparation_failed",
            Self::InvalidInput(_) => "invalid_input",
            Self::SecureField => "secure_field",
            Self::ValueTargetUnsupported => "unsupported_value_target",
            Self::TextNotFound => "text_not_found",
            Self::AmbiguousText => "ambiguous_text",
            Self::AccessibilityActionOutcomeUnknown(_) => "accessibility_action_outcome_unknown",
        }
    }
}

fn classify_effect(before: &[ObservedElement], after: &[ObservedElement]) -> ActionEffect {
    let shared = before.len().min(after.len());
    let changed = before[..shared]
        .iter()
        .zip(&after[..shared])
        .filter(|(left, right)| left != right)
        .count()
        + before.len().abs_diff(after.len());
    ActionEffect {
        kind: if changed == 0 {
            ActionEffectKind::Unchanged
        } else {
            ActionEffectKind::Changed
        },
        changed_elements: changed,
    }
}

pub trait EngineService: Send + Sync {
    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError>;
}

#[derive(Clone)]
pub struct LocalEngine {
    telemetry: Telemetry,
    observations: Arc<Mutex<ObservationStore>>,
}

impl LocalEngine {
    pub fn new(telemetry: Telemetry) -> Self {
        Self::with_observation_ttl(telemetry, DEFAULT_OBSERVATION_TTL)
    }

    pub fn with_observation_ttl(telemetry: Telemetry, ttl: Duration) -> Self {
        Self {
            telemetry,
            observations: Arc::new(Mutex::new(ObservationStore::new(ttl))),
        }
    }

    pub fn snapshot(&self, trace: TraceContext) -> Result<EngineSnapshot, EngineError> {
        match self.handle(EngineRequest::Snapshot, trace)? {
            EngineResponse::Snapshot(snapshot) => Ok(snapshot),
            _ => unreachable!("snapshot request returned the wrong response"),
        }
    }

    pub fn observe(
        &self,
        options: ObserveOptions,
        trace: TraceContext,
    ) -> Result<Observation, EngineError> {
        match self.handle(EngineRequest::Observe(options), trace)? {
            EngineResponse::Observe(observation) => Ok(observation),
            _ => unreachable!("observe request returned the wrong response"),
        }
    }

    pub fn capture(
        &self,
        options: CaptureOptions,
        trace: TraceContext,
    ) -> Result<ScreenCapture, EngineError> {
        match self.handle(EngineRequest::Capture(options), trace)? {
            EngineResponse::Capture(capture) => Ok(capture),
            _ => unreachable!("capture request returned the wrong response"),
        }
    }

    pub fn press(
        &self,
        options: PressOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::Press(options), trace)? {
            EngineResponse::Press(result) => Ok(result),
            _ => unreachable!("press request returned the wrong response"),
        }
    }

    pub fn ax_action(
        &self,
        options: AxActionOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::AxAction(options), trace)? {
            EngineResponse::AxAction(result) => Ok(result),
            _ => unreachable!("AX action request returned the wrong response"),
        }
    }

    pub fn set_value(
        &self,
        options: SetValueOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::SetValue(options), trace)? {
            EngineResponse::SetValue(result) => Ok(result),
            _ => unreachable!("set-value request returned the wrong response"),
        }
    }

    pub fn select_text(
        &self,
        options: SelectTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::SelectText(options), trace)? {
            EngineResponse::SelectText(result) => Ok(result),
            _ => unreachable!("select-text request returned the wrong response"),
        }
    }

    pub fn insert_text(
        &self,
        options: InsertTextOptions,
        trace: TraceContext,
    ) -> Result<ActionResult, EngineError> {
        match self.handle(EngineRequest::InsertText(options), trace)? {
            EngineResponse::InsertText(result) => Ok(result),
            _ => unreachable!("insert-text request returned the wrong response"),
        }
    }

    fn observation_store(&self) -> MutexGuard<'_, ObservationStore> {
        self.observations
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn observed_action(
        &self,
        observation_id: &str,
        element_id: &str,
        action: ObservedAction,
    ) -> Result<ActionResult, EngineError> {
        // Clone the bounded metadata and drop the lookup guard before validation. The consume
        // closure takes its own short guard immediately before native dispatch.
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        let result = native::perform_action(&stored, element_id, action, || {
            let mut observations = self.observation_store();
            observations.consume(observation_id)
        })?;
        Ok(self.action_successor(&stored, result))
    }

    fn observed_set_value(
        &self,
        observation_id: &str,
        element_id: &str,
        text: &str,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(observation_id)
        }?;
        let result = native::set_value(&stored, element_id, text, || {
            let mut observations = self.observation_store();
            observations.consume(observation_id)
        })?;
        Ok(self.action_successor(&stored, result))
    }

    fn observed_select_text(
        &self,
        options: &SelectTextOptions,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        let result = native::select_text(&stored, options, || {
            let mut observations = self.observation_store();
            observations.consume(&options.observation_id)
        })?;
        Ok(self.action_successor(&stored, result))
    }

    fn observed_insert_text(
        &self,
        options: &InsertTextOptions,
    ) -> Result<ActionResult, EngineError> {
        let stored = {
            let mut observations = self.observation_store();
            observations.get(&options.observation_id)
        }?;
        let result = native::insert_text(&stored, options, || {
            let mut observations = self.observation_store();
            observations.consume(&options.observation_id)
        })?;
        Ok(self.action_successor(&stored, result))
    }

    fn action_successor(
        &self,
        stored: &StoredObservation,
        mut result: ActionResult,
    ) -> ActionResult {
        let next_options = ObserveOptions::bounded(
            AppTarget::Pid {
                pid: stored.app.pid,
            },
            stored.options.limit,
            stored.options.max_depth,
        );
        let next_observation_id = Uuid::new_v4().to_string();
        let ttl = { self.observation_store().ttl };
        match native::observe(&next_options, next_observation_id, ttl) {
            Ok(observation) => {
                result.effect = Some(classify_effect(&stored.elements, &observation.elements));
                result.requires_observation = false;
                result.observation_id = Some(observation.observation_id.clone());
                result.expires_in_ms = Some(observation.expires_in_ms);
                result.elements = Some(observation.elements.clone());
                result.truncated = Some(observation.truncated);
                self.observation_store().insert(
                    observation.observation_id.clone(),
                    &observation,
                    next_options,
                );
            }
            Err(error) => {
                // The action already returned success. A failed paired read cannot turn it into a
                // replayable error or claim that its effect is known.
                result.post_read_error = Some(error.code().to_string());
            }
        }
        result
    }
}

impl EngineService for LocalEngine {
    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError> {
        let operation = match request {
            EngineRequest::Snapshot => "engine.snapshot",
            EngineRequest::Permissions => "engine.permissions",
            EngineRequest::Applications => "engine.applications",
            EngineRequest::Observe(_) => "engine.observe",
            EngineRequest::Capture(_) => "engine.capture",
            EngineRequest::Press(_) => "engine.press",
            EngineRequest::AxAction(_) => "engine.ax_action",
            EngineRequest::SetValue(_) => "engine.set_value",
            EngineRequest::SelectText(_) => "engine.select_text",
            EngineRequest::InsertText(_) => "engine.insert_text",
        };
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace);
        let result = match request {
            EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
            EngineRequest::Permissions => Ok(EngineResponse::Permissions(native::permissions())),
            EngineRequest::Applications => native::applications().map(EngineResponse::Applications),
            EngineRequest::Observe(options) => {
                let observation_id = Uuid::new_v4().to_string();
                // End the guard before the native read and registration. Keeping a temporary
                // guard in the call expression would deadlock when `inspect` locks the store.
                let ttl = { self.observation_store().ttl };
                native::observe(&options, observation_id, ttl)
                    .inspect(|observation| {
                        self.observation_store().insert(
                            observation.observation_id.clone(),
                            observation,
                            options.clone(),
                        );
                    })
                    .map(EngineResponse::Observe)
            }
            EngineRequest::Capture(options) => {
                native::capture(&options).map(EngineResponse::Capture)
            }
            EngineRequest::Press(options) => self
                .observed_action(
                    &options.observation_id,
                    &options.element_id,
                    ObservedAction::Press,
                )
                .map(EngineResponse::Press),
            EngineRequest::AxAction(options) => self
                .observed_action(&options.observation_id, &options.element_id, options.action)
                .map(EngineResponse::AxAction),
            EngineRequest::SetValue(options) => self
                .observed_set_value(&options.observation_id, &options.element_id, &options.text)
                .map(EngineResponse::SetValue),
            EngineRequest::SelectText(options) => self
                .observed_select_text(&options)
                .map(EngineResponse::SelectText),
            EngineRequest::InsertText(options) => self
                .observed_insert_text(&options)
                .map(EngineResponse::InsertText),
        };
        match &result {
            Ok(EngineResponse::Snapshot(snapshot)) => {
                span.count("applications", snapshot.applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Applications(applications)) => {
                span.count("applications", applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Permissions(_)) => span.finish(Outcome::Success, None),
            Ok(EngineResponse::Observe(observation)) => {
                span.count("elements", observation.elements.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Capture(capture)) => {
                span.count("pngBytes", capture.png.len() as u64);
                span.count(
                    "pixels",
                    u64::from(capture.pixel_width) * u64::from(capture.pixel_height),
                );
                span.finish(Outcome::Success, None);
            }
            Ok(
                EngineResponse::Press(result)
                | EngineResponse::AxAction(result)
                | EngineResponse::SetValue(result)
                | EngineResponse::SelectText(result)
                | EngineResponse::InsertText(result),
            ) => {
                span.count(
                    "successorElements",
                    result
                        .elements
                        .as_ref()
                        .map_or(0, |elements| elements.len()) as u64,
                );
                span.finish(Outcome::Success, None);
            }
            Err(EngineError::ProtectedTarget(_) | EngineError::WorkerTarget) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("protected_target_refused")),
            ),
            Err(EngineError::UserBlocked) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("user_blocked_refused")),
            ),
            Err(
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
                | EngineError::AmbiguousText,
            ) => span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("native_action_refused")),
            ),
            Err(EngineError::AccessibilityActionOutcomeUnknown(_)) => span.finish(
                Outcome::Unknown,
                Some(SafeLabel::from_static("native_action_outcome_unknown")),
            ),
            Err(_) => span.finish(
                Outcome::Error,
                Some(SafeLabel::from_static("native_engine_failed")),
            ),
        }
        result
    }
}

#[cfg(target_os = "macos")]
mod native {
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::path::Path;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    use accessibility::{AXAttribute, AXUIElement, AXUIElementAttributes};
    use accessibility_sys::{
        AXIsProcessTrusted, AXValueCreate, AXValueGetType, AXValueGetValue, AXValueRef,
        kAXPositionAttribute, kAXSecureTextFieldSubrole, kAXSelectedTextAttribute,
        kAXSelectedTextRangeAttribute, kAXSizeAttribute, kAXValueTypeCFRange, kAXValueTypeCGPoint,
        kAXValueTypeCGSize,
    };
    use core_foundation::{
        array::CFArray,
        base::{CFHash, CFHashCode, CFRange, CFType, TCFType},
        boolean::CFBoolean,
        dictionary::CFDictionary,
        number::CFNumber,
        string::CFString,
    };
    use core_foundation_sys::preferences::CFPreferencesCopyAppValue;
    use core_graphics::access::ScreenCaptureAccess;
    use core_graphics::{
        geometry::{CGPoint, CGRect, CGSize},
        window::{
            CGWindowID, create_description_from_array, create_image, create_window_list,
            kCGNullWindowID, kCGWindowBounds, kCGWindowImageBestResolution,
            kCGWindowImageBoundsIgnoreFraming, kCGWindowLayer, kCGWindowListExcludeDesktopElements,
            kCGWindowListOptionIncludingWindow, kCGWindowListOptionOnScreenOnly, kCGWindowNumber,
            kCGWindowOwnerPID,
        },
    };
    use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
    use objc2_foundation::NSProcessInfo;

    use super::{
        AX_READ_TIMEOUT, ActionResult, ActivationPolicy, AppTarget, ApplicationSnapshot,
        CaptureOptions, ElementFrame, EngineError, EngineSnapshot, InsertTextOptions,
        OBSERVATION_BUDGET, Observation, ObserveOptions, ObservedAction, ObservedElement,
        Permissions, PlatformCapabilities, RunningApplication, ScreenCapture, SelectTextOptions,
        StoredObservation, TextRange, TextSelection, VALIDATION_BUDGET,
    };

    const PROTECTED_BUNDLES: &[(&str, &str)] = &[
        ("com.apple.SecurityAgent", "system_security"),
        ("com.apple.LocalAuthentication.UIAgent", "system_security"),
        (
            "com.apple.LocalAuthenticationRemoteService",
            "system_security",
        ),
        (
            "com.apple.security.Keychain-Circle-Notification",
            "system_security",
        ),
        ("com.apple.EscrowSecurityAlert", "system_security"),
        ("com.apple.NetAuthAgent", "system_security"),
        (
            "com.apple.accessibility.universalAccessAuthWarn",
            "system_permission",
        ),
        (
            "com.apple.tcc.AuthorizationPromptService",
            "system_permission",
        ),
        ("com.apple.CoreLocationAgent", "system_permission"),
        ("com.apple.screencaptureui", "system_permission"),
        ("com.apple.UserNotificationCenter", "system_alert"),
        ("com.apple.coreservices.uiagent", "system_gatekeeper"),
        ("com.apple.XProtectFramework.XProtect", "system_gatekeeper"),
    ];

    const PROTECTED_EXECUTABLES: &[(&str, &str)] = &[
        ("SecurityAgent", "com.apple.SecurityAgent"),
        ("coreautha", "com.apple.LocalAuthentication.UIAgent"),
        (
            "LocalAuthenticationRemoteService",
            "com.apple.LocalAuthenticationRemoteService",
        ),
        (
            "universalAccessAuthWarn",
            "com.apple.accessibility.universalAccessAuthWarn",
        ),
        (
            "AuthorizationPromptService",
            "com.apple.tcc.AuthorizationPromptService",
        ),
        ("UserNotificationCenter", "com.apple.UserNotificationCenter"),
        ("CoreServicesUIAgent", "com.apple.coreservices.uiagent"),
        ("XProtect", "com.apple.XProtectFramework.XProtect"),
        ("screencaptureui", "com.apple.screencaptureui"),
        ("CoreLocationAgent", "com.apple.CoreLocationAgent"),
        ("EscrowSecurityAlert", "com.apple.EscrowSecurityAlert"),
        ("NetAuthAgent", "com.apple.NetAuthAgent"),
    ];

    const DEFAULT_SETTINGS_DOMAIN: &str = "dev.novnski.macos-computer-use.worker";
    const SETTINGS_CACHE_AGE: Duration = Duration::from_secs(1);
    static BLOCK_POLICY: OnceLock<Mutex<BlockPolicyCache>> = OnceLock::new();

    struct BlockPolicyCache {
        domain: String,
        read_at: Instant,
        blocked_apps: HashSet<String>,
    }

    impl BlockPolicyCache {
        fn empty() -> Self {
            Self {
                domain: String::new(),
                read_at: Instant::now()
                    .checked_sub(SETTINGS_CACHE_AGE)
                    .unwrap_or_else(Instant::now),
                blocked_apps: HashSet::new(),
            }
        }

        fn contains(&mut self, key: &str) -> bool {
            let domain = settings_domain();
            if self.domain != domain || self.read_at.elapsed() >= SETTINGS_CACHE_AGE {
                self.blocked_apps = read_blocked_apps(&domain);
                self.domain = domain;
                self.read_at = Instant::now();
            }
            self.blocked_apps.contains(key)
        }
    }

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Ok(EngineSnapshot {
            runtime: "rust".to_string(),
            phase: "native_read_path".to_string(),
            platform: platform(),
            permissions: permissions(),
            applications: applications()?,
        })
    }

    pub fn platform() -> PlatformCapabilities {
        let version = NSProcessInfo::processInfo()
            .operatingSystemVersionString()
            .to_string();
        let architecture = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            value => value,
        };
        PlatformCapabilities {
            os: "macos".to_string(),
            architecture: architecture.to_string(),
            os_version: format!("macOS {version}"),
            accessibility_api: true,
            screen_capture_api: true,
            gpui_shell: true,
        }
    }

    pub fn permissions() -> Permissions {
        // SAFETY: AXIsProcessTrusted is a parameterless, read-only system permission query.
        let accessibility = unsafe { AXIsProcessTrusted() };
        Permissions {
            accessibility,
            screen_recording: ScreenCaptureAccess.preflight(),
            passive: true,
        }
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        let workspace = NSWorkspace::sharedWorkspace();
        let frontmost = workspace
            .frontmostApplication()
            .as_deref()
            .and_then(application)
            .filter(|app| protected_kind(app).is_none() && !is_worker(app));
        let mut running = workspace
            .runningApplications()
            .iter()
            .filter_map(|app| application(&app))
            .filter(|app| protected_kind(app).is_none() && !is_worker(app))
            .collect::<Vec<_>>();
        running.sort_by(|left, right| {
            left.name
                .to_ascii_lowercase()
                .cmp(&right.name.to_ascii_lowercase())
                .then_with(|| left.pid.cmp(&right.pid))
        });
        Ok(ApplicationSnapshot { frontmost, running })
    }

    pub fn observe(
        options: &ObserveOptions,
        observation_id: String,
        ttl: Duration,
    ) -> Result<Observation, EngineError> {
        if !permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let started = Instant::now();
        let app = resolve(&options.target)?;
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let mut elements = Vec::with_capacity(options.limit.min(256));
        let mut truncated = false;
        let mut selected = None;
        let deadline = Instant::now() + OBSERVATION_BUDGET;
        let mut seen = HashSet::new();
        {
            let mut traversal = Traversal {
                options,
                rows: &mut elements,
                truncated: &mut truncated,
                wanted: None,
                selected: &mut selected,
                deadline,
                seen: &mut seen,
            };
            for entry in observation_roots(&root) {
                visit(&entry, 0, &mut traversal);
                if traversal.rows.len() >= options.limit {
                    *traversal.truncated = true;
                    break;
                }
            }
        }
        Ok(Observation {
            observation_id,
            expires_in_ms: u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX),
            app,
            elements,
            truncated,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
            content_policy: "scalar_values_secure_redacted".to_string(),
        })
    }

    pub fn perform_action(
        state: &StoredObservation,
        element_id: &str,
        action: ObservedAction,
        consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        let started = Instant::now();
        let target = validated_target(state, element_id)?;
        let element = target.element;
        let app = target.app;
        let action_name = action.ax_name();
        let native_action = CFString::from_static_string(action_name);
        let supported = element
            .action_names()
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?
            .iter()
            .any(|candidate| candidate.to_string() == action_name);
        if !supported {
            return Err(EngineError::ActionUnsupported(action_name.to_string()));
        }
        element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        // The authority is consumed only after every check that can prove no input was sent. The
        // store operation is atomic, so two concurrent attempts cannot both dispatch.
        if !consume() {
            return Err(EngineError::StaleObservation);
        }
        element
            .perform_action(&native_action)
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(app, element_id, action_name, started))
    }

    pub fn set_value(
        state: &StoredObservation,
        element_id: &str,
        text: &str,
        consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        if text.chars().count() > 100_000 {
            return Err(EngineError::InvalidInput(
                "text exceeds 100000 characters".to_string(),
            ));
        }
        let started = Instant::now();
        let target = validated_target(state, element_id)?;
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if !matches!(
            target.observed.role.as_deref(),
            Some("AXTextField" | "AXTextArea")
        ) {
            return Err(EngineError::ValueTargetUnsupported);
        }
        let settable = target
            .element
            .is_settable(&AXAttribute::value())
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        if !settable {
            return Err(EngineError::ValueTargetUnsupported);
        }
        target
            .element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        if !consume() {
            return Err(EngineError::StaleObservation);
        }
        target
            .element
            .set_value(CFString::new(text).into_CFType())
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(target.app, element_id, "AXSetValue", started))
    }

    pub fn select_text(
        state: &StoredObservation,
        options: &SelectTextOptions,
        consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        if options.text.is_empty() {
            return Err(EngineError::InvalidInput(
                "text must not be empty".to_string(),
            ));
        }
        if options.text.chars().count() > 100_000 {
            return Err(EngineError::InvalidInput(
                "text exceeds 100000 characters".to_string(),
            ));
        }
        if options
            .prefix
            .as_deref()
            .is_some_and(|value| value.chars().count() > 10_000)
            || options
                .suffix
                .as_deref()
                .is_some_and(|value| value.chars().count() > 10_000)
        {
            return Err(EngineError::InvalidInput(
                "prefix and suffix must not exceed 10000 characters".to_string(),
            ));
        }
        let started = Instant::now();
        let target = validated_target(state, &options.element_id)?;
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if !matches!(
            target.observed.role.as_deref(),
            Some("AXTextField" | "AXTextArea")
        ) {
            return Err(EngineError::ValueTargetUnsupported);
        }
        let value = target
            .observed
            .value
            .as_deref()
            .ok_or(EngineError::ValueTargetUnsupported)?;
        let prefix = options.prefix.as_deref().unwrap_or("");
        let suffix = options.suffix.as_deref().unwrap_or("");
        let sought = format!("{prefix}{}{suffix}", options.text);
        let mut matches = value.match_indices(&sought);
        let (matched_at, _) = matches.next().ok_or(EngineError::TextNotFound)?;
        if matches.next().is_some() {
            return Err(EngineError::AmbiguousText);
        }
        let text_at = matched_at + prefix.len();
        let mut location = value[..text_at].encode_utf16().count();
        let mut length = options.text.encode_utf16().count();
        match options.selection {
            TextSelection::Text => {}
            TextSelection::CursorBefore => length = 0,
            TextSelection::CursorAfter => {
                location = location.saturating_add(length);
                length = 0;
            }
        }
        let location = isize::try_from(location).map_err(|_| {
            EngineError::InvalidInput("selected-text location exceeds CFIndex".to_string())
        })?;
        let length = isize::try_from(length).map_err(|_| {
            EngineError::InvalidInput("selected-text length exceeds CFIndex".to_string())
        })?;
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
        let settable = target
            .element
            .is_settable(&attribute)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        if !settable {
            return Err(EngineError::ValueTargetUnsupported);
        }
        target
            .element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        let range = CFRange::init(location, length);
        // SAFETY: `range` remains alive through AXValueCreate; the create-rule result is wrapped
        // immediately and released by CFType on every later path.
        let reference =
            unsafe { AXValueCreate(kAXValueTypeCFRange, (&raw const range).cast::<c_void>()) };
        if reference.is_null() {
            return Err(EngineError::ActionPreparation(
                "AXValueCreate returned null".to_string(),
            ));
        }
        // SAFETY: AXValueCreate returns a retained Core Foundation object compatible with CFType.
        let range_value = unsafe { CFType::wrap_under_create_rule(reference.cast()) };
        if !consume() {
            return Err(EngineError::StaleObservation);
        }
        target
            .element
            .set_attribute(&attribute, range_value)
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(
            target.app,
            &options.element_id,
            "AXSelectText",
            started,
        ))
    }

    pub fn insert_text(
        state: &StoredObservation,
        options: &InsertTextOptions,
        consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        if options.text.is_empty() {
            return Err(EngineError::InvalidInput(
                "text must not be empty".to_string(),
            ));
        }
        if options.text.chars().count() > 100_000 {
            return Err(EngineError::InvalidInput(
                "text exceeds 100000 characters".to_string(),
            ));
        }
        let started = Instant::now();
        let target = validated_target(state, &options.element_id)?;
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        if !matches!(
            target.observed.role.as_deref(),
            Some("AXTextField" | "AXTextArea")
        ) || target.observed.selected_text_range.is_none()
        {
            return Err(EngineError::ValueTargetUnsupported);
        }
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXSelectedTextAttribute));
        let settable = target
            .element
            .is_settable(&attribute)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        if !settable {
            return Err(EngineError::ValueTargetUnsupported);
        }
        target
            .element
            .set_messaging_timeout(3.0)
            .map_err(|error| EngineError::ActionPreparation(error.to_string()))?;
        if !consume() {
            return Err(EngineError::StaleObservation);
        }
        target
            .element
            .set_attribute(&attribute, CFString::new(&options.text).into_CFType())
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
        Ok(action_result(
            target.app,
            &options.element_id,
            "AXInsertText",
            started,
        ))
    }

    struct ValidatedTarget {
        app: RunningApplication,
        element: AXUIElement,
        observed: ObservedElement,
    }

    fn validated_target(
        state: &StoredObservation,
        element_id: &str,
    ) -> Result<ValidatedTarget, EngineError> {
        if !permissions().accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        let expected = state
            .elements
            .iter()
            .find(|element| element.id == element_id)
            .ok_or(EngineError::ElementNotObserved)?;
        let has_identity = [
            expected.identifier.as_deref(),
            expected.title.as_deref(),
            expected.description.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|value| !value.trim().is_empty());
        if expected.frame.is_none() || !has_identity {
            return Err(EngineError::ElementIdentityUnavailable);
        }
        let app = resolve(&AppTarget::Pid { pid: state.app.pid })?;
        if app.name != state.app.name || app.bundle_id != state.app.bundle_id {
            return Err(EngineError::ElementChanged);
        }
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let mut elements = Vec::with_capacity(state.options.limit.min(256));
        let mut validation_truncated = false;
        let mut selected = None;
        let deadline = Instant::now() + VALIDATION_BUDGET;
        let mut seen = HashSet::new();
        {
            let mut traversal = Traversal {
                options: &state.options,
                rows: &mut elements,
                truncated: &mut validation_truncated,
                wanted: Some(element_id),
                selected: &mut selected,
                deadline,
                seen: &mut seen,
            };
            for entry in observation_roots(&root) {
                visit(&entry, 0, &mut traversal);
                if traversal.selected.is_some() || traversal.rows.len() >= state.options.limit {
                    break;
                }
            }
        }
        let current = elements
            .iter()
            .find(|element| element.id == element_id)
            .ok_or(EngineError::ElementChanged)?;
        if current.role != expected.role
            || current.subrole != expected.subrole
            || current.identifier != expected.identifier
            || current.title != expected.title
            || current.description != expected.description
            || current.secure != expected.secure
            || current.value != expected.value
            || current.selected_text_range != expected.selected_text_range
            || !same_frame(current.frame, expected.frame)
        {
            return Err(EngineError::ElementChanged);
        }
        if current.enabled == Some(false) {
            return Err(EngineError::ElementDisabled);
        }
        let element = selected.ok_or(EngineError::ElementChanged)?;
        Ok(ValidatedTarget {
            app,
            element,
            observed: current.clone(),
        })
    }

    fn action_result(
        app: RunningApplication,
        element_id: &str,
        action: &str,
        started: Instant,
    ) -> ActionResult {
        ActionResult {
            app,
            element_id: element_id.to_string(),
            action: action.to_string(),
            dispatched: true,
            requires_observation: true,
            observation_id: None,
            expires_in_ms: None,
            elements: None,
            truncated: None,
            effect: None,
            post_read_error: None,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        }
    }

    fn observation_roots(root: &AXUIElement) -> Vec<AXUIElement> {
        let windows = root
            .windows()
            .ok()
            .map(|windows| {
                windows
                    .iter()
                    .map(|window| window.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if !windows.is_empty() {
            return windows;
        }
        vec![
            root.focused_window()
                .or_else(|_| root.main_window())
                .unwrap_or_else(|_| root.clone()),
        ]
    }

    fn same_frame(current: Option<ElementFrame>, expected: Option<ElementFrame>) -> bool {
        let (Some(current), Some(expected)) = (current, expected) else {
            return false;
        };
        (current.x - expected.x).abs() <= 1.0
            && (current.y - expected.y).abs() <= 1.0
            && (current.width - expected.width).abs() <= 1.0
            && (current.height - expected.height).abs() <= 1.0
    }

    pub fn capture(options: &CaptureOptions) -> Result<ScreenCapture, EngineError> {
        let current_permissions = permissions();
        if !current_permissions.accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        if !current_permissions.screen_recording {
            return Err(EngineError::ScreenRecordingNotAllowed);
        }
        let started = Instant::now();
        let app = resolve(&options.target)?;
        let root = AXUIElement::application(app.pid);
        root.set_messaging_timeout(2.5)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let window = root
            .focused_window()
            .or_else(|_| root.main_window())
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let frame = frame(&window).ok_or_else(|| {
            EngineError::AccessibilityRead("focused window has no finite frame".to_string())
        })?;
        let (window_id, bounds) = core_graphics_window(app.pid, frame)?;
        let image = create_image(
            bounds,
            kCGWindowListOptionIncludingWindow,
            window_id,
            kCGWindowImageBoundsIgnoreFraming | kCGWindowImageBestResolution,
        )
        .ok_or_else(|| EngineError::Capture("CoreGraphics returned no image".to_string()))?;
        let pixel_width = u32::try_from(image.width())
            .map_err(|_| EngineError::Capture("image width exceeds u32".to_string()))?;
        let pixel_height = u32::try_from(image.height())
            .map_err(|_| EngineError::Capture("image height exceeds u32".to_string()))?;
        let png = encode_png(&image)?;
        Ok(ScreenCapture {
            app,
            window_id,
            frame,
            pixel_width,
            pixel_height,
            png,
            elapsed_ms: started.elapsed().as_secs_f64() * 1_000.0,
        })
    }

    fn core_graphics_window(
        pid: i32,
        expected: ElementFrame,
    ) -> Result<(CGWindowID, CGRect), EngineError> {
        let list = create_window_list(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID,
        )
        .ok_or(EngineError::WindowNotFound)?;
        let descriptions =
            create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
        // SAFETY: these are immortal CoreGraphics key constants; the get-rule wrappers retain
        // them for the duration of the local CFString values.
        let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
        let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
        let number_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
        let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
        let mut candidates = Vec::new();
        for description in descriptions.iter() {
            if dictionary_number(&description, &owner_key) != Some(i64::from(pid))
                || dictionary_number(&description, &layer_key) != Some(0)
            {
                continue;
            }
            let Some(window_id) = dictionary_number(&description, &number_key)
                .and_then(|value| u32::try_from(value).ok())
            else {
                continue;
            };
            let Some(bounds) = description
                .find(&bounds_key)
                .and_then(|value| value.downcast::<CFDictionary>())
                .and_then(|value| CGRect::from_dict_representation(&value))
            else {
                continue;
            };
            let score = (bounds.origin.x - expected.x).abs()
                + (bounds.origin.y - expected.y).abs()
                + (bounds.size.width - expected.width).abs()
                + (bounds.size.height - expected.height).abs();
            if score.is_finite() {
                candidates.push((score, window_id, bounds));
            }
        }
        candidates.sort_by(|left, right| left.0.total_cmp(&right.0));
        candidates
            .into_iter()
            .next()
            .map(|(_, id, bounds)| (id, bounds))
            .ok_or(EngineError::WindowNotFound)
    }

    fn dictionary_number(
        dictionary: &CFDictionary<CFString, CFType>,
        key: &CFString,
    ) -> Option<i64> {
        dictionary.find(key)?.downcast::<CFNumber>()?.to_i64()
    }

    fn encode_png(image: &core_graphics::image::CGImage) -> Result<Vec<u8>, EngineError> {
        let width = image.width();
        let height = image.height();
        if width == 0
            || height == 0
            || image.bits_per_component() != 8
            || image.bits_per_pixel() != 32
        {
            return Err(EngineError::Capture(format!(
                "unsupported CoreGraphics image {}x{} {}bpc {}bpp",
                width,
                height,
                image.bits_per_component(),
                image.bits_per_pixel()
            )));
        }
        let row_bytes = image.bytes_per_row();
        let data = image.data();
        let source = data.bytes();
        let required = row_bytes
            .checked_mul(height)
            .ok_or_else(|| EngineError::Capture("image byte count overflow".to_string()))?;
        if source.len() < required || row_bytes < width.saturating_mul(4) {
            return Err(EngineError::Capture(
                "CoreGraphics image buffer is shorter than its geometry".to_string(),
            ));
        }
        let mut rgba = vec![0_u8; width.saturating_mul(height).saturating_mul(4)];
        for y in 0..height {
            for x in 0..width {
                let input = y * row_bytes + x * 4;
                let output = (y * width + x) * 4;
                // CGWindow images are 8-bit little-endian premultiplied-first (BGRA in memory).
                rgba[output] = source[input + 2];
                rgba[output + 1] = source[input + 1];
                rgba[output + 2] = source[input];
                rgba[output + 3] = source[input + 3];
            }
        }
        let width = u32::try_from(width)
            .map_err(|_| EngineError::Capture("PNG width exceeds u32".to_string()))?;
        let height = u32::try_from(height)
            .map_err(|_| EngineError::Capture("PNG height exceeds u32".to_string()))?;
        let mut encoded = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut encoded, width, height);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder
                .write_header()
                .map_err(|error| EngineError::Capture(error.to_string()))?;
            writer
                .write_image_data(&rgba)
                .map_err(|error| EngineError::Capture(error.to_string()))?;
        }
        Ok(encoded)
    }

    fn resolve(target: &AppTarget) -> Result<RunningApplication, EngineError> {
        let workspace = NSWorkspace::sharedWorkspace();
        if matches!(target, AppTarget::Frontmost) {
            let app = workspace
                .frontmostApplication()
                .as_deref()
                .and_then(application)
                .ok_or(EngineError::ApplicationNotFound)?;
            ensure_target_allowed(&app)?;
            return Ok(app);
        }
        let mut matches = workspace
            .runningApplications()
            .iter()
            .filter_map(|candidate| {
                let app = application(&candidate)?;
                let matched = match target {
                    AppTarget::Pid { pid } => app.pid == *pid,
                    AppTarget::Query { query } => {
                        app.name.eq_ignore_ascii_case(query)
                            || app
                                .bundle_id
                                .as_deref()
                                .is_some_and(|bundle| bundle.eq_ignore_ascii_case(query))
                    }
                    AppTarget::Frontmost => false,
                };
                matched.then_some(app)
            })
            .collect::<Vec<_>>();
        match matches.len() {
            0 => Err(EngineError::ApplicationNotFound),
            1 => {
                let app = matches.remove(0);
                ensure_target_allowed(&app)?;
                Ok(app)
            }
            count => Err(EngineError::ApplicationAmbiguous(count)),
        }
    }

    fn ensure_target_allowed(app: &RunningApplication) -> Result<(), EngineError> {
        if is_worker(app) {
            return Err(EngineError::WorkerTarget);
        }
        if let Some(kind) = protected_kind(app) {
            return Err(EngineError::ProtectedTarget(kind));
        }
        if target_key(app).is_some_and(|key| {
            BLOCK_POLICY
                .get_or_init(|| Mutex::new(BlockPolicyCache::empty()))
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains(&key)
        }) {
            return Err(EngineError::UserBlocked);
        }
        Ok(())
    }

    fn is_worker(app: &RunningApplication) -> bool {
        app.pid == i32::try_from(std::process::id()).unwrap_or(-1)
    }

    fn protected_kind(app: &RunningApplication) -> Option<String> {
        if let Some(bundle) = app.bundle_id.as_deref() {
            if let Some((_, kind)) = PROTECTED_BUNDLES.iter().find(|(id, _)| *id == bundle) {
                return Some((*kind).to_string());
            }
            if std::env::var("MACOS_COMPUTER_USE_EXTRA_PROTECTED_BUNDLE_IDS")
                .ok()
                .is_some_and(|value| {
                    value
                        .split(',')
                        .map(str::trim)
                        .any(|candidate| !candidate.is_empty() && candidate == bundle)
                })
            {
                return Some("system_security".to_string());
            }
        }
        let executable = executable_name(app.pid)?;
        let bundle = PROTECTED_EXECUTABLES
            .iter()
            .find_map(|(name, bundle)| (*name == executable).then_some(*bundle))?;
        PROTECTED_BUNDLES
            .iter()
            .find_map(|(id, kind)| (*id == bundle).then_some((*kind).to_string()))
    }

    fn executable_name(pid: i32) -> Option<String> {
        let path = executable_path(pid)?;
        Path::new(&path)
            .file_name()
            .and_then(|value| value.to_str())
            .map(ToOwned::to_owned)
    }

    fn executable_path(pid: i32) -> Option<String> {
        let mut buffer = [0_u8; 4_096];
        // SAFETY: `buffer` is valid writable storage and proc_pidpath writes at most its length.
        let written = unsafe {
            libc::proc_pidpath(
                pid,
                buffer.as_mut_ptr().cast::<c_void>(),
                u32::try_from(buffer.len()).ok()?,
            )
        };
        let written = usize::try_from(written).ok()?;
        let bytes = buffer.get(..written)?;
        let end = bytes
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(bytes.len());
        std::str::from_utf8(bytes.get(..end)?)
            .ok()
            .map(ToOwned::to_owned)
    }

    fn target_key(app: &RunningApplication) -> Option<String> {
        app.bundle_id
            .clone()
            .or_else(|| executable_path(app.pid).map(|path| format!("path:{path}")))
    }

    fn settings_domain() -> String {
        std::env::var("MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN")
            .ok()
            .filter(|value| {
                !value.is_empty()
                    && value.len() <= 255
                    && value.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_')
                    })
            })
            .unwrap_or_else(|| DEFAULT_SETTINGS_DOMAIN.to_string())
    }

    fn read_blocked_apps(domain: &str) -> HashSet<String> {
        let key = CFString::new("InterfaceSettings");
        let application = CFString::new(domain);
        // SAFETY: both CFStrings remain alive for the call. The Copy-rule result is null or retained.
        let raw = unsafe {
            CFPreferencesCopyAppValue(key.as_concrete_TypeRef(), application.as_concrete_TypeRef())
        };
        if raw.is_null() {
            return HashSet::new();
        }
        // SAFETY: CFPreferencesCopyAppValue returns a retained CF property list object.
        let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
        let Some(settings) = value.downcast::<CFDictionary>() else {
            return HashSet::new();
        };
        // SAFETY: this retains the same dictionary while assigning its property-list key/value
        // types; CFPreferences dictionaries contain CFString keys and CFType values.
        let settings: CFDictionary<CFString, CFType> =
            unsafe { CFDictionary::wrap_under_get_rule(settings.as_concrete_TypeRef()) };
        let blocked_key = CFString::new("blockedApps");
        let Some(blocked) = settings
            .find(&blocked_key)
            .and_then(|value| value.downcast::<CFArray>())
        else {
            return HashSet::new();
        };
        // SAFETY: InterfaceSettings.blockedApps is a property-list array of CFType dictionaries.
        let blocked: CFArray<CFType> =
            unsafe { CFArray::wrap_under_get_rule(blocked.as_concrete_TypeRef()) };
        let row_key = CFString::new("key");
        blocked
            .iter()
            .take(500)
            .filter_map(|value| value.downcast::<CFDictionary>())
            .map(|row| {
                // SAFETY: blockedApps entries are property-list dictionaries.
                unsafe {
                    CFDictionary::<CFString, CFType>::wrap_under_get_rule(row.as_concrete_TypeRef())
                }
            })
            .filter_map(|row| {
                row.find(&row_key)
                    .and_then(|value| value.downcast::<CFString>())
                    .map(|value| value.to_string())
            })
            .filter(|value| !value.is_empty() && value.len() <= 4_096)
            .collect()
    }

    struct Traversal<'a> {
        options: &'a ObserveOptions,
        rows: &'a mut Vec<ObservedElement>,
        truncated: &'a mut bool,
        wanted: Option<&'a str>,
        selected: &'a mut Option<AXUIElement>,
        deadline: Instant,
        seen: &'a mut HashSet<CFHashCode>,
    }

    fn visit(element: &AXUIElement, depth: usize, traversal: &mut Traversal<'_>) {
        let now = Instant::now();
        if traversal.rows.len() >= traversal.options.limit || now >= traversal.deadline {
            *traversal.truncated = true;
            return;
        }
        // SAFETY: the retained AXUIElement is a Core Foundation object alive for this call.
        let identity = unsafe { CFHash(element.as_CFTypeRef()) };
        if !traversal.seen.insert(identity) {
            return;
        }
        let remaining = traversal.deadline.saturating_duration_since(now);
        let per_read = AX_READ_TIMEOUT.min(remaining).as_secs_f32().max(0.01);
        if element.set_messaging_timeout(per_read).is_err() {
            *traversal.truncated = true;
            return;
        }
        let role = element.role().ok().map(|value| value.to_string());
        let subrole = element.subrole().ok().map(|value| value.to_string());
        let secure = subrole.as_deref() == Some(kAXSecureTextFieldSubrole);
        // A secure element is a leaf for observation. Never ask it for AXValue or descendants: a
        // custom accessibility implementation must not get another opportunity to expose a secret.
        let children = (!secure).then(|| element.children().ok()).flatten();
        let child_count = children
            .as_ref()
            .and_then(|value| usize::try_from(value.len()).ok())
            .unwrap_or(0);
        let value = if secure {
            Some("[REDACTED]".to_string())
        } else {
            element.value().ok().and_then(scalar_value)
        };
        let text = (role.as_deref() == Some("AXStaticText"))
            .then(|| value.clone())
            .flatten();
        let actions = role
            .as_deref()
            .filter(|role| may_have_actions(role))
            .and_then(|_| element.action_names().ok())
            .map(|actions| {
                actions
                    .iter()
                    .take(32)
                    .map(|action| action.to_string().chars().take(128).collect())
                    .collect()
            })
            .unwrap_or_default();
        let selected_text_range = (!secure && role.as_deref().is_some_and(may_have_text_selection))
            .then(|| ax_range(element, kAXSelectedTextRangeAttribute))
            .flatten();
        let id = format!("r{}", traversal.rows.len() + 1);
        if traversal.wanted == Some(id.as_str()) {
            *traversal.selected = Some(element.clone());
        }
        traversal.rows.push(ObservedElement {
            id,
            depth,
            role,
            subrole,
            title: element.title().ok().map(|value| value.to_string()),
            text,
            value,
            secure,
            actions,
            selected_text_range,
            description: element.description().ok().map(|value| value.to_string()),
            identifier: element.identifier().ok().map(|value| value.to_string()),
            enabled: element.enabled().ok().map(bool::from),
            focused: element.focused().ok().map(bool::from),
            child_count,
            frame: frame(element),
        });
        if traversal.wanted.is_some() && traversal.selected.is_some() {
            return;
        }
        if depth >= traversal.options.max_depth {
            if child_count > 0 {
                *traversal.truncated = true;
            }
            return;
        }
        if let Some(children) = children {
            for child in children.iter() {
                visit(&child, depth + 1, traversal);
                if traversal.wanted.is_some() && traversal.selected.is_some() {
                    break;
                }
                if traversal.rows.len() >= traversal.options.limit {
                    *traversal.truncated = true;
                    break;
                }
            }
        }
    }

    fn scalar_value(value: CFType) -> Option<String> {
        if let Some(value) = value.clone().downcast::<CFString>() {
            return Some(value.to_string().chars().take(4_000).collect());
        }
        if let Some(value) = value.clone().downcast::<CFBoolean>() {
            return Some(bool::from(value).to_string());
        }
        value
            .downcast::<CFNumber>()
            .and_then(|number| number.to_f64())
            .filter(|number| number.is_finite())
            .map(|number| number.to_string())
    }

    fn may_have_actions(role: &str) -> bool {
        matches!(
            role,
            "AXButton"
                | "AXCheckBox"
                | "AXCell"
                | "AXComboBox"
                | "AXDisclosureTriangle"
                | "AXLink"
                | "AXMenuItem"
                | "AXPopUpButton"
                | "AXRadioButton"
                | "AXRow"
                | "AXSlider"
                | "AXTab"
                | "AXTextArea"
                | "AXTextField"
        )
    }

    fn may_have_text_selection(role: &str) -> bool {
        matches!(
            role,
            "AXComboBox" | "AXSearchField" | "AXTextArea" | "AXTextField"
        )
    }

    fn frame(element: &AXUIElement) -> Option<ElementFrame> {
        let position = ax_point(element, kAXPositionAttribute)?;
        let size = ax_size(element, kAXSizeAttribute)?;
        if !position.x.is_finite()
            || !position.y.is_finite()
            || !size.width.is_finite()
            || !size.height.is_finite()
            || size.width < 0.0
            || size.height < 0.0
        {
            return None;
        }
        Some(ElementFrame {
            x: position.x,
            y: position.y,
            width: size.width,
            height: size.height,
        })
    }

    fn ax_point(element: &AXUIElement, name: &'static str) -> Option<CGPoint> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        use core_foundation::base::TCFType as _;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is a retained CF object and remains alive through this function.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGPoint {
            return None;
        }
        let mut point = CGPoint::new(0.0, 0.0);
        // SAFETY: the AX value type was checked as CGPoint and `point` is valid writable storage.
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGPoint,
                (&raw mut point).cast::<c_void>(),
            )
        }
        .then_some(point)
    }

    fn ax_size(element: &AXUIElement, name: &'static str) -> Option<CGSize> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        use core_foundation::base::TCFType as _;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is a retained CF object and remains alive through this function.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCGSize {
            return None;
        }
        let mut size = CGSize::new(0.0, 0.0);
        // SAFETY: the AX value type was checked as CGSize and `size` is valid writable storage.
        unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCGSize,
                (&raw mut size).cast::<c_void>(),
            )
        }
        .then_some(size)
    }

    fn ax_range(element: &AXUIElement, name: &'static str) -> Option<TextRange> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        let value = element.attribute(&attribute).ok()?;
        let reference = value.as_CFTypeRef().cast_mut().cast() as AXValueRef;
        // SAFETY: `value` is retained through this function and the decoded type is checked first.
        if unsafe { AXValueGetType(reference) } != kAXValueTypeCFRange {
            return None;
        }
        let mut range = CFRange::init(0, 0);
        // SAFETY: the AX value type was checked as CFRange and `range` is writable storage.
        let decoded = unsafe {
            AXValueGetValue(
                reference,
                kAXValueTypeCFRange,
                (&raw mut range).cast::<c_void>(),
            )
        };
        let location = usize::try_from(range.location).ok()?;
        let length = usize::try_from(range.length).ok()?;
        decoded.then_some(TextRange { location, length })
    }

    fn application(app: &NSRunningApplication) -> Option<RunningApplication> {
        let activation_policy = match app.activationPolicy() {
            NSApplicationActivationPolicy::Regular => ActivationPolicy::Regular,
            NSApplicationActivationPolicy::Accessory => ActivationPolicy::Accessory,
            _ => return None,
        };
        let pid = app.processIdentifier();
        let name = app.localizedName()?.to_string();
        if pid <= 0 || name.trim().is_empty() {
            return None;
        }
        Some(RunningApplication {
            pid,
            name,
            bundle_id: app.bundleIdentifier().map(|value| value.to_string()),
            active: app.isActive(),
            activation_policy,
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use std::time::Duration;

    use super::{
        ActionResult, ApplicationSnapshot, CaptureOptions, EngineError, EngineSnapshot,
        InsertTextOptions, Observation, ObserveOptions, ObservedAction, Permissions, ScreenCapture,
        SelectTextOptions, StoredObservation,
    };

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn permissions() -> Permissions {
        Permissions {
            accessibility: false,
            screen_recording: false,
            passive: true,
        }
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn observe(
        _options: &ObserveOptions,
        _observation_id: String,
        _ttl: Duration,
    ) -> Result<Observation, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn capture(_options: &CaptureOptions) -> Result<ScreenCapture, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn perform_action(
        _state: &StoredObservation,
        _element_id: &str,
        _action: ObservedAction,
        _consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn set_value(
        _state: &StoredObservation,
        _element_id: &str,
        _text: &str,
        _consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn select_text(
        _state: &StoredObservation,
        _options: &SelectTextOptions,
        _consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn insert_text(
        _state: &StoredObservation,
        _options: &InsertTextOptions,
        _consume: impl FnOnce() -> bool,
    ) -> Result<ActionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
}
