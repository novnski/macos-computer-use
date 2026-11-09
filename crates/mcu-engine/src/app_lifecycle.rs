use crate::{
    RunningApplication,
    system::{AppIdentity, LaunchIdentity},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StartAppOptions {
    pub app: String,
    pub open: Option<Vec<String>>,
    #[serde(default)]
    pub on_agent_desk: bool,
    pub placement: Option<String>,
    pub summary: Option<String>,
}

pub(crate) struct StartPlan {
    pub launch: LaunchIdentity,
    pub running: Option<AppIdentity>,
    pub app: RunningApplication,
    pub documents: Vec<String>,
    pub baseline_window_ids: Vec<u32>,
    pub wait_window_ids: Option<Vec<u32>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QuitAppOptions {
    pub app: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub protected_pids: Vec<i32>,
    #[serde(default = "quit_timeout")]
    pub timeout_ms: u64,
    pub summary: Option<String>,
}
fn quit_timeout() -> u64 {
    5_000
}

#[derive(Clone)]
pub(crate) struct LaunchPlacement {
    pub cancelled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub settled: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub report: std::sync::Arc<std::sync::Mutex<serde_json::Value>>,
}

pub(crate) type LaunchPlacementRegistry =
    std::collections::HashMap<(String, i32, uuid::Uuid), LaunchPlacement>;
