//! Allowlisted presentation metadata and retained activity interchange. Never infer content.
use crate::ElementFrame;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
fn default_client() -> String {
    "MCP client".into()
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub id: String,
    pub session: String,
    #[serde(default = "default_client")]
    pub client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub operation: String,
    pub state: String,
    pub started_ms: u64,
    pub duration_ms: u64,
    pub app_pid: Option<i32>,
    pub app_name: Option<String>,
    pub target_key: Option<String>,
    pub target: Option<ElementFrame>,
    #[serde(default)]
    pub window_bounds: Option<ElementFrame>,
    #[serde(skip)]
    pub window_id: Option<u32>,
    pub delivery: String,
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effect: Option<String>,
}
/// Live task presence is separate from retained history and is never persisted.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityTask {
    pub session: String,
    pub client: String,
    pub started_ms: u64,
    pub last_request_ms: u64,
    pub in_flight: usize,
    pub app_pid: Option<i32>,
    pub app_name: Option<String>,
    pub target_key: Option<String>,
    pub display_requested: bool,
    /// The task's latest operation, such as `clipboard` or `press`.
    pub operation: String,
}
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
}
pub fn activity_timestamp(ms: u64) -> String {
    i64::try_from(ms)
        .ok()
        .and_then(chrono::DateTime::<chrono::Utc>::from_timestamp_millis)
        .map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_default()
}
pub fn activity_today_ms() -> u64 {
    chrono::Local::now()
        .date_naive()
        .and_hms_opt(0, 0, 0)
        .and_then(|d| d.and_local_timezone(chrono::Local).earliest())
        .map(|d| d.timestamp_millis().max(0) as u64)
        .unwrap_or_else(now_ms)
}
pub fn activity_entry_json(entry: &ActivityEntry) -> Value {
    let outcome = if entry.delivery == "unknown" {
        "unknown"
    } else {
        match entry.state.as_str() {
            "finished" => "success",
            "waiting" | "acting" => "pending",
            "interrupted" => "unknown",
            _ => "error",
        }
    };
    let mut value = json!({"id":entry.id,"session":entry.session,"client":entry.client,"method":entry.operation,"operation":entry.operation,"time":activity_timestamp(entry.started_ms),"t":entry.started_ms,"durationMs":entry.duration_ms,"outcome":outcome,"state":entry.state,"delivery":entry.delivery});
    if let Some(name) = &entry.app_name {
        value["app"] = json!(name);
    }
    if let Some(pid) = entry.app_pid {
        value["pid"] = json!(pid);
    }
    if let Some(key) = &entry.target_key {
        value[if key.starts_with('/') {
            "identity"
        } else {
            "bundleId"
        }] = json!(key);
    }
    for (key, item) in [
        ("summary", &entry.summary),
        ("error", &entry.error_code),
        ("effect", &entry.effect),
        ("thumbnail", &entry.thumbnail),
    ] {
        if let Some(item) = item {
            value[key] = json!(item);
        }
    }
    value
}
