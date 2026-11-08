use serde::{Deserialize, Serialize};

use crate::{AppTarget, ElementFrame, Observation, ObservedElement, RunningApplication};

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
    /// The blocker window has a close button (AXCloseButton); its observation ID only in
    /// `macos_observe` with `includeBlockers`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub close_button: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_button_element_id: Option<String>,
    /// An open or save panel: ordinary file-chooser UI, also as a sheet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub file_panel: bool,
    /// A protected window showing the Scripts helper's Automation prompt for the target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation_prompt: Option<serde_json::Value>,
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

/// Classify sheets and app-modal windows from an already-authorized passive observation.
/// No Accessibility calls or actions are made here. This is shared by blocker reads and quit.
pub fn app_blockers(observation: &Observation) -> Vec<Blocker> {
    let by_id = observation
        .elements
        .iter()
        .map(|element| (element.id.as_str(), element))
        .collect::<std::collections::HashMap<_, _>>();
    observation
        .elements
        .iter()
        .filter(|element| {
            element.role.as_deref() == Some("AXSheet")
                || (element.role.as_deref() == Some("AXWindow") && element.modal == Some(true))
        })
        .map(|candidate| {
            let descendants = observation
                .elements
                .iter()
                .filter(|element| app_blocker_descendant_of(element, &candidate.id, &by_id))
                .collect::<Vec<_>>();
            let buttons = descendants
                .iter()
                .filter(|element| {
                    matches!(
                        element.role.as_deref(),
                        Some("AXButton" | "AXPopUpButton" | "AXMenuButton")
                    )
                })
                .filter(|element| {
                    element
                        .title
                        .as_deref()
                        .is_some_and(|title| !title.is_empty())
                })
                .take(12)
                .copied()
                .collect::<Vec<_>>();
            let mut texts = descendants
                .iter()
                .filter(|element| element.role.as_deref() == Some("AXStaticText"))
                .filter_map(|element| {
                    let text = element.value.as_deref().unwrap_or_default().trim();
                    (!text.is_empty()).then(|| text.chars().take(300).collect::<String>())
                })
                .take(40)
                .collect::<Vec<_>>();
            let sheet = candidate.role.as_deref() == Some("AXSheet");
            let panel = candidate
                .identifier
                .as_deref()
                .is_some_and(|id| matches!(id, "open-panel" | "save-panel"));
            let original_title = candidate.title.as_deref().unwrap_or_default();
            let style = if panel {
                "panel"
            } else if original_title.is_empty() && !texts.is_empty() && !buttons.is_empty() {
                "alert"
            } else {
                "custom"
            };
            let kind = if sheet {
                "app_sheet"
            } else if style == "alert" {
                "app_alert"
            } else if style == "panel" || original_title.is_empty() {
                "app_dialog"
            } else {
                "app_modal_window"
            };
            let mut title = original_title.chars().take(200).collect::<String>();
            if title.is_empty() && style == "alert" && !texts.is_empty() {
                title = texts.remove(0);
            }
            let message = texts.join("\n").chars().take(600).collect();
            let close = descendants.iter().find(|element| {
                element.role.as_deref() == Some("AXButton")
                    && element.subrole.as_deref() == Some("AXCloseButton")
                    && element.enabled != Some(false)
            });
            let parent_window = app_blocker_parent_window(candidate, &by_id, observation);
            Blocker {
                kind: kind.to_string(),
                scope: if sheet { "window" } else { "app" }.to_string(),
                owner_bundle_id: observation.app.bundle_id.clone().unwrap_or_default(),
                owner_pid: observation.app.pid,
                owner_name: observation.app.name.clone(),
                window_id: app_blocker_window_id(candidate, observation),
                parent_window_id: parent_window
                    .and_then(|element| app_blocker_window_id(element, observation)),
                title,
                message,
                buttons: buttons
                    .iter()
                    .map(|element| {
                        element
                            .title
                            .as_deref()
                            .unwrap_or_default()
                            .chars()
                            .take(80)
                            .collect()
                    })
                    .collect(),
                button_element_ids: buttons.iter().map(|element| element.id.clone()).collect(),
                blocks_target: sheet || candidate.modal == Some(true),
                agent_may_dismiss: true,
                protected: false,
                reason: if sheet {
                    "sheet_on_window"
                } else {
                    "app_modal"
                }
                .to_string(),
                style: Some(style.to_string()),
                bounds: candidate.frame,
                has_secure_field: descendants.iter().any(|element| element.secure),
                role: candidate.role.clone(),
                subrole: candidate.subrole.clone(),
                layer: None,
                readable: true,
                text_truncated: false,
                file_panel: panel,
                close_button: close.is_some(),
                close_button_element_id: close.map(|element| element.id.clone()),
                automation_prompt: None,
            }
        })
        .collect()
}

fn app_blocker_descendant_of(
    element: &ObservedElement,
    ancestor_id: &str,
    by_id: &std::collections::HashMap<&str, &ObservedElement>,
) -> bool {
    let mut parent = element.parent_id.as_deref();
    for _ in 0..64 {
        let Some(parent_id) = parent else {
            return false;
        };
        if parent_id == ancestor_id {
            return true;
        }
        parent = by_id
            .get(parent_id)
            .and_then(|value| value.parent_id.as_deref());
    }
    false
}

fn app_blocker_parent_window<'a>(
    candidate: &ObservedElement,
    by_id: &std::collections::HashMap<&str, &'a ObservedElement>,
    observation: &'a Observation,
) -> Option<&'a ObservedElement> {
    let mut parent = candidate.parent_id.as_deref();
    for _ in 0..64 {
        let parent_id = parent?;
        let element = *by_id.get(parent_id)?;
        if element.role.as_deref() == Some("AXWindow") {
            return Some(element);
        }
        parent = element.parent_id.as_deref();
    }
    candidate.frame.and_then(|sheet| {
        observation.elements.iter().find(|element| {
            element.role.as_deref() == Some("AXWindow")
                && element.id != candidate.id
                && element.frame.is_some_and(|window| {
                    sheet.x >= window.x - 2.0
                        && sheet.y >= window.y - 2.0
                        && sheet.x + sheet.width <= window.x + window.width + 2.0
                        && sheet.y + sheet.height <= window.y + window.height + 2.0
                })
        })
    })
}

fn app_blocker_window_id(element: &ObservedElement, observation: &Observation) -> Option<u32> {
    let bounds = element.frame?;
    let title = element.title.as_deref().unwrap_or_default();
    observation
        .windows
        .iter()
        .find(|window| {
            (bounds.width - window.bounds.width).abs() < 2.0
                && (bounds.height - window.bounds.height).abs() < 2.0
                && (title.is_empty() || window.title.is_empty() || title == window.title)
        })
        .map(|window| window.window_id)
}
