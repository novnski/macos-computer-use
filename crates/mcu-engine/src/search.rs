//! Projection over a completed, retained observation. Traversal and action authority stay intact.
use serde::{Deserialize, Serialize};

use crate::{EngineError, ObservedElement};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default)]
    pub interactive: bool,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

fn default_limit() -> usize {
    20
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchCounts {
    pub searched: usize,
    pub total: usize,
}

impl SearchQuery {
    pub fn validate(&self) -> Result<(), EngineError> {
        if self.role.is_none()
            && self.title.is_none()
            && self.value.is_none()
            && self.text.is_none()
        {
            return Err(crate::perception::error(
                "invalid_input",
                "supply role, title, value or text",
            ));
        }
        if !(1..=200).contains(&self.limit) {
            return Err(crate::perception::error(
                "invalid_input",
                "search limit must be 1 to 200",
            ));
        }
        for (field, limit) in [
            (&self.role, 200),
            (&self.title, 1000),
            (&self.value, 1000),
            (&self.text, 1000),
        ] {
            if field.as_ref().is_some_and(|value| {
                let length = value.encode_utf16().count();
                length == 0 || length > limit
            }) {
                return Err(crate::perception::error(
                    "invalid_input",
                    "search fields exceed their public bounds",
                ));
            }
        }
        Ok(())
    }

    pub fn matches(&self, element: &ObservedElement) -> bool {
        let role = element.role.as_deref().unwrap_or("");
        if self.interactive && !search_interactive(role, &element.actions, element.focused) {
            return false;
        }
        // Preserve the current Rust public matcher, including repeated AX prefixes and Unicode
        // lowercase. This intentionally performs no trimming, normalization or locale folding.
        if let Some(expected) = &self.role
            && role.trim_start_matches("AX").to_lowercase()
                != expected.to_lowercase().trim_start_matches("ax")
        {
            return false;
        }
        for (actual, expected) in [(&element.title, &self.title), (&element.value, &self.value)] {
            if let Some(expected) = expected
                && !actual
                    .as_deref()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&expected.to_lowercase())
            {
                return false;
            }
        }
        if let Some(expected) = &self.text {
            let expected = expected.to_lowercase();
            if ![&element.title, &element.value, &element.description]
                .into_iter()
                .any(|field| {
                    field
                        .as_deref()
                        .unwrap_or("")
                        .to_lowercase()
                        .contains(&expected)
                })
            {
                return false;
            }
        }
        true
    }

    pub fn project(&self, elements: &mut Vec<ObservedElement>) -> SearchCounts {
        let searched = elements.len();
        elements.retain(|element| self.matches(element));
        let total = elements.len();
        elements.truncate(self.limit);
        SearchCounts { searched, total }
    }
}

impl SearchCounts {
    pub fn valid_for(&self, elements: &[ObservedElement], query: &SearchQuery) -> bool {
        self.searched <= 2000
            && self.total <= self.searched
            && elements.len() == self.total.min(query.limit)
            && elements.iter().all(|element| query.matches(element))
    }
}

/// Shared with public observation formatting so interactive search and display cannot diverge.
pub fn search_interactive(role: &str, actions: &[String], focused: Option<bool>) -> bool {
    const ANCHORS: &[&str] = &[
        "AXApplication",
        "AXWindow",
        "AXSheet",
        "AXDrawer",
        "AXPopover",
        "AXMenuBar",
        "AXMenu",
    ];
    const CONTROLS: &[&str] = &[
        "AXButton",
        "AXCheckBox",
        "AXRadioButton",
        "AXPopUpButton",
        "AXMenuButton",
        "AXComboBox",
        "AXTextField",
        "AXTextArea",
        "AXSearchField",
        "AXSlider",
        "AXIncrementor",
        "AXStepper",
        "AXLink",
        "AXMenuItem",
        "AXMenuBarItem",
        "AXDisclosureTriangle",
        "AXColorWell",
        "AXDateField",
        "AXRow",
        "AXTab",
        "AXDockItem",
    ];
    const ACTIONS: &[&str] = &[
        "AXPress",
        "AXConfirm",
        "AXPick",
        "AXIncrement",
        "AXDecrement",
        "AXOpen",
        "AXCancel",
    ];
    ANCHORS.contains(&role)
        || CONTROLS.contains(&role)
        || actions
            .iter()
            .any(|action| ACTIONS.contains(&action.as_str()))
        || focused == Some(true)
}
