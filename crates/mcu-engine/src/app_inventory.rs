//! Typed, read-only application inventory and shared public projections.
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::{fs, path::PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplicationInventoryProbe {
    pub pid: i32,
    pub bundle_id: String,
    #[serde(default)]
    pub hold_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exception_phase: Option<ApplicationInventoryExceptionPhase>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApplicationInventoryExceptionPhase {
    Workspace,
    Pid,
    Bundle,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplicationInventoryKind {
    Regular,
    Accessory,
    SystemUi,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApplicationInventoryActivationPolicy {
    Regular,
    Accessory,
    Prohibited,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationInventoryEntry {
    pub pid: i32,
    pub bundle_id: String,
    #[serde(default)]
    pub bundle_id_is_path: bool,
    pub name: String,
    pub path: String,
    pub canonical_path: String,
    pub is_running: bool,
    pub is_frontmost: bool,
    pub kind: ApplicationInventoryKind,
    pub activation_policy: Option<ApplicationInventoryActivationPolicy>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationInventoryDecision {
    pub pid: i32,
    pub accepted: bool,
    pub reason: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationInventoryDiagnostic {
    pub requested: ApplicationInventoryProbe,
    pub process_mode: String,
    pub raw_workspace_match_count: usize,
    pub raw_workspace_matches: Vec<ApplicationInventoryDecision>,
    pub direct_pid: Option<ApplicationInventoryDecision>,
    pub bundle_match_count: usize,
    pub bundle_match_pids: Vec<i32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationInventory {
    pub entries: Vec<ApplicationInventoryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic: Option<ApplicationInventoryDiagnostic>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationListItem {
    pub pid: i32,
    pub bundle_id: String,
    pub name: String,
    pub path: String,
    pub is_running: bool,
    pub is_frontmost: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ApplicationInventoryKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activation_policy: Option<ApplicationInventoryActivationPolicy>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JsApplicationListItem {
    pub id: String,
    pub display_name: String,
    pub is_running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ApplicationInventoryKind>,
}

/// Asks the engine to return only the rows a caller shows instead of the whole inventory.
/// The engine projects from its complete inventory, so duplicate-bundle IDs stay exact, while
/// background agents' paths never cross the process boundary for a caller that hides them.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApplicationRowsRequest {
    pub shape: ApplicationRowShape,
    #[serde(default)]
    pub include_background: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApplicationRowShape {
    Js,
    Public,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "shape", content = "rows", rename_all = "snake_case")]
pub enum ApplicationRows {
    Js(Vec<JsApplicationListItem>),
    Public(Vec<ApplicationListItem>),
}

impl ApplicationRows {
    pub fn len(&self) -> usize {
        match self {
            Self::Js(rows) => rows.len(),
            Self::Public(rows) => rows.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

impl ApplicationInventory {
    fn visible(
        &self,
        include_background: bool,
    ) -> impl Iterator<Item = &ApplicationInventoryEntry> {
        self.entries.iter().filter(move |entry| {
            include_background
                || !entry.is_running
                || entry.activation_policy == Some(ApplicationInventoryActivationPolicy::Regular)
        })
    }

    pub fn public_rows(&self, include_background: bool) -> Vec<ApplicationListItem> {
        self.visible(include_background)
            .map(|entry| ApplicationListItem {
                pid: entry.pid,
                bundle_id: entry.bundle_id.clone(),
                name: entry.name.clone(),
                path: entry.path.clone(),
                is_running: entry.is_running,
                is_frontmost: entry.is_frontmost,
                kind: include_background.then_some(entry.kind),
                activation_policy: include_background
                    .then_some(entry.activation_policy)
                    .flatten(),
            })
            .collect()
    }

    pub fn rows(&self, request: ApplicationRowsRequest) -> ApplicationRows {
        match request.shape {
            ApplicationRowShape::Js => {
                ApplicationRows::Js(self.js_rows(request.include_background))
            }
            ApplicationRowShape::Public => {
                ApplicationRows::Public(self.public_rows(request.include_background))
            }
        }
    }

    pub fn js_rows(&self, include_background: bool) -> Vec<JsApplicationListItem> {
        let mut paths: HashMap<String, (HashSet<&str>, usize)> = HashMap::new();
        for entry in &self.entries {
            if !entry.bundle_id.is_empty() {
                let group = paths
                    .entry(entry.bundle_id.to_ascii_lowercase())
                    .or_default();
                group.0.insert(&entry.canonical_path);
                if entry.is_running {
                    group.1 += 1;
                }
            }
        }
        self.visible(include_background)
            .map(|entry| {
                let duplicate = paths
                    .get(&entry.bundle_id.to_ascii_lowercase())
                    .is_some_and(|(paths, running)| paths.len() > 1 || *running > 1);
                JsApplicationListItem {
                    id: if duplicate && entry.is_running {
                        entry.pid.to_string()
                    } else if duplicate {
                        entry.canonical_path.clone()
                    } else if entry.bundle_id.is_empty() {
                        entry.pid.to_string()
                    } else {
                        entry.bundle_id.clone()
                    },
                    display_name: entry.name.clone(),
                    is_running: entry.is_running,
                    kind: include_background.then_some(entry.kind),
                }
            })
            .collect()
    }
}

/// Ordered, bounded bundle directories used by installed-app lookup and App Intents inspection.
pub(crate) fn installed_apps() -> Vec<PathBuf> {
    let mut bases = vec![
        PathBuf::from("/Applications"),
        PathBuf::from("/Applications/Utilities"),
        PathBuf::from("/System/Applications"),
        PathBuf::from("/System/Applications/Utilities"),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        bases.push(PathBuf::from(home).join("Applications"));
    }
    let mut paths = bases
        .into_iter()
        .filter_map(|base| fs::read_dir(base).ok())
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
        .take(4096)
        .collect::<Vec<_>>();
    paths.sort();
    paths.dedup();
    paths
}
