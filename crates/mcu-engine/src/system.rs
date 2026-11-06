//! Observation-gated public macOS lifecycle/window subset. Unsupported surfaces are explicit.
use crate::{AppTarget, InterventionStatus, RunningApplication, WindowBounds};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SystemReadOptions {
    App {
        target: AppTarget,
    },
    Launch {
        #[serde(rename = "bundlePath")]
        bundle_path: String,
    },
    Topology,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", from = "SystemActionWire")]
pub struct SystemActionOptions {
    pub observation_id: String,
    #[serde(flatten)]
    pub action: SystemAction,
}

// Every action is a struct variant so even no-argument actions reject extra fields. Avoid
// flatten during deserialization: internally tagged flattened enums borrow buffered entries,
// making an outer deny_unknown_fields reject valid action keys as well as invalid ones.
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum SystemActionWire {
    Start {
        observation_id: String,
    },
    Activate {
        observation_id: String,
    },
    Quit {
        observation_id: String,
    },
    Raise {
        observation_id: String,
        window_id: String,
    },
    Move {
        observation_id: String,
        window_id: String,
        x: f64,
        y: f64,
    },
    Resize {
        observation_id: String,
        window_id: String,
        width: f64,
        height: f64,
    },
    Minimize {
        observation_id: String,
        window_id: String,
    },
    Unminimize {
        observation_id: String,
        window_id: String,
    },
    Close {
        observation_id: String,
        window_id: String,
    },
    Fullscreen {
        observation_id: String,
        window_id: String,
        enabled: bool,
        allow_space_switch: bool,
    },
    SetFrame {
        observation_id: String,
        window_id: String,
        x: Option<f64>,
        y: Option<f64>,
        width: Option<f64>,
        height: Option<f64>,
    },
    MoveToDisplay {
        observation_id: String,
        window_id: String,
        display_id: u32,
    },
    MoveToAgentDisplay {
        observation_id: String,
        window_id: String,
    },
}

impl From<SystemActionWire> for SystemActionOptions {
    fn from(wire: SystemActionWire) -> Self {
        let (observation_id, action) = match wire {
            SystemActionWire::Start { observation_id } => (observation_id, SystemAction::Start),
            SystemActionWire::Activate { observation_id } => {
                (observation_id, SystemAction::Activate)
            }
            SystemActionWire::Quit { observation_id } => (observation_id, SystemAction::Quit),
            SystemActionWire::Minimize {
                observation_id,
                window_id,
            } => (observation_id, SystemAction::Minimize { window_id }),
            SystemActionWire::Unminimize {
                observation_id,
                window_id,
            } => (observation_id, SystemAction::Unminimize { window_id }),
            SystemActionWire::Close {
                observation_id,
                window_id,
            } => (observation_id, SystemAction::Close { window_id }),
            SystemActionWire::Fullscreen {
                observation_id,
                window_id,
                enabled,
                allow_space_switch,
            } => (
                observation_id,
                SystemAction::Fullscreen {
                    window_id,
                    enabled,
                    allow_space_switch,
                },
            ),
            SystemActionWire::SetFrame {
                observation_id,
                window_id,
                x,
                y,
                width,
                height,
            } => (
                observation_id,
                SystemAction::SetFrame {
                    window_id,
                    x,
                    y,
                    width,
                    height,
                },
            ),
            SystemActionWire::MoveToDisplay {
                observation_id,
                window_id,
                display_id,
            } => (
                observation_id,
                SystemAction::MoveToDisplay {
                    window_id,
                    display_id,
                },
            ),
            SystemActionWire::MoveToAgentDisplay {
                observation_id,
                window_id,
            } => (
                observation_id,
                SystemAction::MoveToAgentDisplay { window_id },
            ),
            SystemActionWire::Raise {
                observation_id,
                window_id,
            } => (observation_id, SystemAction::Raise { window_id }),
            SystemActionWire::Move {
                observation_id,
                window_id,
                x,
                y,
            } => (observation_id, SystemAction::Move { window_id, x, y }),
            SystemActionWire::Resize {
                observation_id,
                window_id,
                width,
                height,
            } => (
                observation_id,
                SystemAction::Resize {
                    window_id,
                    width,
                    height,
                },
            ),
        };
        Self {
            observation_id,
            action,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum SystemAction {
    Start,
    Activate,
    Quit,
    Raise {
        #[serde(rename = "windowId")]
        window_id: String,
    },
    Move {
        #[serde(rename = "windowId")]
        window_id: String,
        x: f64,
        y: f64,
    },
    Resize {
        #[serde(rename = "windowId")]
        window_id: String,
        width: f64,
        height: f64,
    },
    Minimize {
        #[serde(rename = "windowId")]
        window_id: String,
    },
    Unminimize {
        #[serde(rename = "windowId")]
        window_id: String,
    },
    Close {
        #[serde(rename = "windowId")]
        window_id: String,
    },
    Fullscreen {
        #[serde(rename = "windowId")]
        window_id: String,
        enabled: bool,
        #[serde(rename = "allowSpaceSwitch")]
        allow_space_switch: bool,
    },
    SetFrame {
        #[serde(rename = "windowId")]
        window_id: String,
        x: Option<f64>,
        y: Option<f64>,
        width: Option<f64>,
        height: Option<f64>,
    },
    MoveToDisplay {
        #[serde(rename = "windowId")]
        window_id: String,
        #[serde(rename = "displayId")]
        display_id: u32,
    },
    MoveToAgentDisplay {
        #[serde(rename = "windowId")]
        window_id: String,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemWindow {
    pub id: String,
    pub window_id: Option<u32>,
    pub title: String,
    #[serde(skip)]
    pub(crate) title_fingerprint: u64,
    #[serde(rename = "match")]
    pub match_strategy: String,
    pub subrole: Option<String>,
    pub modal: Option<bool>,
    pub protected: bool,
    pub protection_reason: Option<String>,
    pub main: Option<bool>,
    pub focused: Option<bool>,
    pub on_screen: Option<bool>,
    pub display_id: Option<u32>,
    pub space_ids: Option<Vec<i64>>,
    pub quartz_bounds: Option<WindowBounds>,
    pub bounds: WindowBounds,
    pub movable: bool,
    pub resizable: bool,
    pub raisable: bool,
    pub minimized: Option<bool>,
    pub minimizable: bool,
    pub full_screen: Option<bool>,
    pub full_screen_supported: bool,
    pub closable: bool,
    /// False for ambiguous/protected windows and incomplete reads. Every operation checks its own capability.
    pub actionable: bool,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDisplay {
    pub display_id: u32,
    pub bounds: WindowBounds,
    pub main: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSnapshot {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub focus_guard_events: Vec<serde_json::Value>,
    pub observation_id: Option<String>,
    pub observed_at: String,
    pub expires_in_ms: u64,
    pub app: Option<RunningApplication>,
    pub windows: Vec<SystemWindow>,
    pub displays: Vec<SystemDisplay>,
    pub truncated: bool,
    /// Private VM only: codes and counts explaining an incomplete window read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_diagnostic: Option<serde_json::Value>,
    pub intervention: Option<InterventionStatus>,
    pub unsupported: Vec<String>,
    pub content_policy: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemActionResult {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub focus_guard_events: Vec<serde_json::Value>,
    pub status: String,
    pub confirmed: bool,
    pub dispatched: bool,
    pub unchanged: Option<bool>,
    pub app: Option<RunningApplication>,
    pub window: Option<SystemWindow>,
    /// A successful dispatch never grants another action authority.
    pub requires_observation: bool,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_restored: Option<bool>,
    pub before: Option<SystemWindow>,
    pub after: Option<SystemWindow>,
    pub frontmost: SystemFrontmost,
    pub matched: Option<bool>,
    pub settled: Option<bool>,
    pub closed: Option<bool>,
    pub sheet_presented: Option<bool>,
    pub became_main: Option<bool>,
    pub front_within_app: Option<bool>,
    pub app_window_order: Option<Vec<u32>>,
    pub gtk_focused: Option<bool>,
    pub requested: Option<WindowBounds>,
    pub source_display_id: Option<u32>,
    pub target_display_id: Option<u32>,
    pub on_target_display: Option<bool>,
    pub clamped: Option<bool>,
    pub placement: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFrontmost {
    pub before_pid: Option<i32>,
    pub after_pid: Option<i32>,
    pub changed: bool,
    pub target_activated: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct AppIdentity {
    pub app: RunningApplication,
    pub executable: String,
    pub launched_at: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct LaunchIdentity {
    pub path: String,
    pub bundle_id: String,
    pub executable: String,
    pub files: Vec<LaunchFileIdentity>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct LaunchFileIdentity {
    pub device: u64,
    pub inode: u64,
    pub size: u64,
    pub modified: (i64, i64),
    pub changed: (i64, i64),
    pub mode: u32,
    pub owner: (u32, u32),
}

#[derive(Clone)]
pub(crate) struct SystemAuthority {
    pub created: std::time::Instant,
    pub session_id: String,
    pub snapshot: SystemSnapshot,
    pub identity: Option<AppIdentity>,
    pub launch: Option<LaunchIdentity>,
    pub intervention: InterventionStatus,
}

pub(crate) const SYSTEM_UNSUPPORTED: &[&str] = &[
    "system_ui",
    "menu_extras",
    "notifications",
    "dock",
    "spaces",
    "discard_changes",
    "force_quit",
    "document_open",
    "app_reopen",
];
