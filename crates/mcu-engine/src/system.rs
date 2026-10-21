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
}

impl From<SystemActionWire> for SystemActionOptions {
    fn from(wire: SystemActionWire) -> Self {
        let (observation_id, action) = match wire {
            SystemActionWire::Start { observation_id } => (observation_id, SystemAction::Start),
            SystemActionWire::Activate { observation_id } => {
                (observation_id, SystemAction::Activate)
            }
            SystemActionWire::Quit { observation_id } => (observation_id, SystemAction::Quit),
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
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemWindow {
    pub id: String,
    pub window_id: Option<u32>,
    pub title: String,
    pub bounds: WindowBounds,
    pub movable: bool,
    pub resizable: bool,
    pub raisable: bool,
    /// False for ambiguous CG/AX identity, modal windows and incomplete reads.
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
    pub observation_id: Option<String>,
    pub observed_at: String,
    pub expires_in_ms: u64,
    pub app: Option<RunningApplication>,
    pub windows: Vec<SystemWindow>,
    pub displays: Vec<SystemDisplay>,
    pub truncated: bool,
    pub intervention: Option<InterventionStatus>,
    pub unsupported: Vec<String>,
    pub content_policy: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemActionResult {
    pub status: String,
    pub confirmed: bool,
    pub app: Option<RunningApplication>,
    pub window: Option<SystemWindow>,
    /// A successful dispatch never grants another action authority.
    pub requires_observation: bool,
    pub elapsed_ms: u64,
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
    "window_close",
    "window_minimize",
    "window_fullscreen",
    "discard_changes",
    "force_quit",
    "document_open",
    "app_reopen",
];
