use serde::{Deserialize, Serialize};

#[path = "blocker_summary.rs"]
pub(crate) mod summary;
pub use summary::settings_bundle;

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
    /// Titles of the blocker's default (Return) and cancel (Escape) buttons, when it has them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_button: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_button: Option<String>,
    /// Another process that draws the blocker's view, such as the open and save panel service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_service: Option<serde_json::Value>,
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
/// A System Settings sheet is a protected permission decision unless it is part of a file
/// chooser (docs/features/blockers.md; docs/features/tool-loop.md, 11ab).
pub fn app_blockers(observation: &Observation) -> Vec<Blocker> {
    let by_id = observation
        .elements
        .iter()
        .map(|element| (element.id.as_str(), element))
        .collect::<std::collections::HashMap<_, _>>();
    let children = summary::children(&observation.elements);
    let settings = settings_bundle(observation.app.bundle_id.as_deref());
    let candidates = observation
        .elements
        .iter()
        .filter(|element| {
            element.role.as_deref() == Some("AXSheet")
                || (element.role.as_deref() == Some("AXWindow") && element.modal == Some(true))
        })
        .collect::<Vec<_>>();
    let choosers = candidates
        .iter()
        .copied()
        .filter(|candidate| summary::file_panel(candidate, &children))
        .collect::<Vec<_>>();
    candidates
        .iter()
        .map(|candidate| {
            let original_title = candidate.title.as_deref().unwrap_or_default();
            let found = summary::summarize(candidate, original_title, &children);
            let sheet = candidate.role.as_deref() == Some("AXSheet");
            let remote = found.remote.first();
            let panel = candidate
                .identifier
                .as_deref()
                .is_some_and(|id| matches!(id, "open-panel" | "save-panel"))
                || remote
                    .and_then(|owner| owner.bundle_id.as_deref())
                    .is_some_and(|bundle| bundle.starts_with("com.apple.appkit.xpc."));
            // NSAlert: untitled, text and buttons, and always a default (Return) button. An
            // accessory field (NSAlert.accessoryView) keeps it an alert; a content view does not.
            let style = if panel {
                "panel"
            } else if original_title.is_empty()
                && candidate.default_button.is_some()
                && found.content_views == 0
                && !found.buttons.is_empty()
                && !found.texts.is_empty()
            {
                "alert"
            } else {
                "custom"
            };
            let part_of_chooser =
                settings && sheet && summary::part_of_chooser(candidate, &choosers, &children);
            let protected = settings && sheet && !part_of_chooser;
            let kind = if protected {
                "system_permission"
            } else if sheet {
                "app_sheet"
            } else if style == "alert" {
                "app_alert"
            } else if style == "panel" || original_title.is_empty() {
                "app_dialog"
            } else {
                "app_modal_window"
            };
            // An untitled alert takes its first text as the title; the message keeps every
            // text, so a sheet whose only text is its prompt still reports it as the message.
            let mut title = original_title.chars().take(200).collect::<String>();
            if title.is_empty() && style == "alert" {
                title = found.texts.first().cloned().unwrap_or_default();
            }
            let message = found.texts.join("\n").chars().take(600).collect();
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
                buttons: found
                    .buttons
                    .iter()
                    .map(|element| {
                        element
                            .title
                            .as_deref()
                            .unwrap_or_default()
                            .trim()
                            .chars()
                            .take(80)
                            .collect()
                    })
                    .collect(),
                button_element_ids: found
                    .buttons
                    .iter()
                    .map(|element| element.id.clone())
                    .collect(),
                blocks_target: sheet || candidate.modal == Some(true),
                agent_may_dismiss: !protected,
                protected,
                reason: if sheet {
                    "sheet_on_window"
                } else {
                    "app_modal"
                }
                .to_string(),
                style: Some(style.to_string()),
                bounds: candidate.frame,
                has_secure_field: found.secure,
                role: candidate.role.clone(),
                subrole: candidate.subrole.clone(),
                layer: None,
                readable: true,
                text_truncated: found.truncated,
                file_panel: part_of_chooser || summary::file_panel(candidate, &children),
                close_button: found.close.is_some(),
                close_button_element_id: found.close.map(|element| element.id.clone()),
                default_button: candidate.default_button.clone(),
                cancel_button: candidate.cancel_button.clone(),
                remote_service: remote.map(
                    |owner| serde_json::json!({"pid": owner.pid, "bundleId": owner.bundle_id}),
                ),
                automation_prompt: None,
            }
        })
        .collect()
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
        // A sheet attached to another sheet (a file chooser's Go to Folder) names that sheet.
        if matches!(element.role.as_deref(), Some("AXWindow" | "AXSheet")) {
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
