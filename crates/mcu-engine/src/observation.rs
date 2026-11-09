use serde::{Deserialize, Serialize};

use crate::{
    AppTarget, Blocker, BlockerScanStatus, Distraction, InterventionStatus, ObservedElement,
    ObservedWindow, RunningApplication,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObserveOptions {
    pub target: AppTarget,
    pub limit: usize,
    pub max_depth: usize,
    pub include_blockers: bool,
    pub request_web_accessibility: bool,
    #[serde(default)]
    pub include_menu_bar: bool,
    #[serde(default)]
    pub window_id: Option<u32>,
}

impl ObserveOptions {
    pub fn bounded(target: AppTarget, limit: usize, max_depth: usize) -> Self {
        Self {
            target,
            limit: limit.clamp(1, 2_000),
            max_depth: max_depth.clamp(1, 32),
            include_blockers: false,
            request_web_accessibility: true,
            include_menu_bar: false,
            window_id: None,
        }
    }

    pub fn with_blockers(mut self, include_blockers: bool) -> Self {
        self.include_blockers = include_blockers;
        self
    }

    pub fn passive_only(mut self) -> Self {
        self.request_web_accessibility = false;
        self
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObservationAuthorityMode {
    #[default]
    Standard,
    RetainedElementsOnly,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    #[serde(default)]
    pub authority_mode: ObservationAuthorityMode,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub focus_guard_events: Vec<serde_json::Value>,
    pub observation_id: String,
    pub observed_at: String,
    pub expires_in_ms: u64,
    pub app: RunningApplication,
    pub intervention: InterventionStatus,
    pub elements: Vec<ObservedElement>,
    pub windows: Vec<ObservedWindow>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub native_blockers: Vec<Blocker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker_scan: Option<BlockerScanStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub distractions: Vec<Distraction>,
    pub truncated: bool,
    pub elapsed_ms: f64,
    pub content_policy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_unresponsive: Option<AppUnresponsiveStatus>,
    pub truncated_by_time: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_accessibility: Option<WebAccessibilityStatus>,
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
