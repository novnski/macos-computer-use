use serde::{Deserialize, Serialize};

use crate::{AppTarget, ElementFrame, Observation, RunningApplication};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockerOptions {
    pub target: Option<AppTarget>,
    pub limit: usize,
    pub max_depth: usize,
}

impl BlockerOptions {
    pub fn bounded(target: Option<AppTarget>, limit: usize, max_depth: usize) -> Self {
        Self {
            target,
            limit: limit.clamp(1, 2_000),
            max_depth: max_depth.clamp(1, 32),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocker {
    pub kind: String,
    pub scope: String,
    pub owner_bundle_id: String,
    pub owner_pid: i32,
    pub owner_name: String,
    pub window_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_window_id: Option<u32>,
    pub title: String,
    pub message: String,
    pub buttons: Vec<String>,
    pub button_element_ids: Vec<String>,
    pub blocks_target: bool,
    pub agent_may_dismiss: bool,
    pub protected: bool,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<ElementFrame>,
    pub has_secure_field: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subrole: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer: Option<i64>,
    pub readable: bool,
    pub text_truncated: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockerScanStatus {
    pub window_rows: usize,
    pub eligible_rows: usize,
    pub protected_processes: usize,
    pub foreign_processes: usize,
    pub foreign_modal_blockers: usize,
    pub settings_processes: usize,
    pub settings_sheets: usize,
    pub settings_file_panels_skipped: usize,
    pub timed_out_reads: u8,
    pub blockers: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockerSnapshot {
    pub target: Option<RunningApplication>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<Observation>,
    pub blockers: Vec<Blocker>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker_scan: Option<BlockerScanStatus>,
    pub checked_at: String,
    pub window_names_readable: bool,
}
