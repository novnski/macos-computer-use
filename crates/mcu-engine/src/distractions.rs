use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};

use crate::ElementFrame;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Distraction {
    pub kind: String,
    pub owner_name: String,
    pub owner_bundle_id: String,
    pub owner_pid: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_id: Option<String>,
    pub title: String,
    pub text: String,
    pub buttons: Vec<String>,
    pub button_element_ids: Vec<String>,
    pub bounds: ElementFrame,
    pub system_lookalike: bool,
    pub appeared_after_last_action: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flagged_earlier: Option<bool>,
    pub overlaps_target: bool,
    pub note: String,
}

#[derive(Default)]
struct State {
    baselines: HashMap<(String, i32), HashSet<u32>>,
    flagged: HashMap<String, HashSet<u32>>,
}

#[derive(Default)]
pub(crate) struct DistractionTracker {
    state: Mutex<State>,
}

impl DistractionTracker {
    pub(crate) fn baseline(
        &self,
        session_id: &str,
        pid: i32,
        current: &HashSet<u32>,
    ) -> HashSet<u32> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.baselines.len() >= 256
            && !state.baselines.contains_key(&(session_id.to_string(), pid))
        {
            state.baselines.clear();
        }
        state
            .baselines
            .entry((session_id.to_string(), pid))
            .or_insert_with(|| current.clone())
            .clone()
    }

    pub(crate) fn note_action(&self, session_id: &str, pid: i32, current: HashSet<u32>) {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .baselines
            .insert((session_id.to_string(), pid), current);
    }

    pub(crate) fn flagged(&self, session_id: &str) -> HashSet<u32> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .flagged
            .get(session_id)
            .cloned()
            .unwrap_or_default()
    }

    pub(crate) fn flag(&self, session_id: &str, ids: impl IntoIterator<Item = u32>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let flagged = state.flagged.entry(session_id.to_string()).or_default();
        flagged.extend(ids);
        if flagged.len() > 100 {
            flagged.clear();
        }
    }

    pub(crate) fn forget(&self, session_id: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .baselines
            .retain(|(session, _), _| session != session_id);
        state.flagged.remove(session_id);
    }
}
