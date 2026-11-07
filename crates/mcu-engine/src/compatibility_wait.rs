use crate::{AppTarget, Observation};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitMatch {
    pub role: Option<String>,
    pub subrole: Option<String>,
    pub title: Option<String>,
    pub identifier: Option<String>,
    pub value: Option<String>,
    pub description: Option<String>,
    #[serde(default)]
    pub exact: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum CompatibilityWaitCondition {
    #[serde(rename = "element")]
    Element {
        state: String,
        #[serde(rename = "match")]
        selector: WaitMatch,
        #[serde(rename = "fromValue", default)]
        from_value: Option<String>,
    },
    #[serde(rename = "window")]
    Window {
        event: String,
        #[serde(rename = "type", default)]
        window_type: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        exact: bool,
    },
    #[serde(rename = "focusChanged")]
    FocusChanged {
        #[serde(rename = "match", default)]
        selector: Option<WaitMatch>,
    },
    #[serde(rename = "app")]
    App {
        event: String,
        #[serde(rename = "bundleId", default)]
        bundle_id: Option<String>,
        #[serde(rename = "thresholdMs", default)]
        threshold_ms: Option<u64>,
    },
    #[serde(rename = "visualSettle")]
    VisualSettle {
        #[serde(rename = "quietMs", default)]
        quiet_ms: Option<u64>,
        #[serde(rename = "windowId", default)]
        window_id: Option<u32>,
    },
    #[serde(rename = "file")]
    File {
        path: String,
        state: String,
        #[serde(rename = "stableMs", default)]
        stable_ms: Option<u64>,
    },
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitMode {
    #[default]
    Any,
    All,
}

fn default_timeout() -> u64 {
    10_000
}
fn default_recheck() -> u64 {
    1_000
}
fn default_limit() -> usize {
    80
}
fn default_depth() -> usize {
    10
}
fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatibilityWaitOptions {
    #[serde(default)]
    pub target: Option<AppTarget>,
    pub conditions: Vec<CompatibilityWaitCondition>,
    #[serde(default)]
    pub mode: WaitMode,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    #[serde(default = "default_recheck")]
    pub recheck_ms: u64,
    #[serde(default = "yes")]
    pub observe: bool,
    #[serde(default = "default_limit")]
    pub limit: usize,
    #[serde(default = "default_depth")]
    pub depth: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatibilityWaitResult {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub focus_guard_events: Vec<serde_json::Value>,
    pub wait_id: String,
    pub matched: bool,
    pub mode: WaitMode,
    pub elapsed_ms: u64,
    pub started_at_epoch_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_at_epoch_ms: Option<u64>,
    pub matched_conditions: Vec<usize>,
    pub trigger: String,
    pub conditions: Vec<serde_json::Value>,
    pub events: serde_json::Value,
    pub resources: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<Observation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation_error: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation_skipped: Option<String>,
}

#[derive(Clone)]
pub(crate) struct NativeWaitEvent {
    pub notification: String,
    pub element_id: Option<String>,
    pub element: Option<crate::ObservedElement>,
    pub app: Option<crate::RunningApplication>,
}
