use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::{EngineError, FocusGuardStatus, ForegroundMode, ForegroundPolicyStatus};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum OperatorCommand {
    Pause,
    Resume,
    StopAll,
    StopTarget {
        key: String,
        name: String,
    },
    SetForegroundPolicy {
        mode: ForegroundMode,
        idle_seconds: u64,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorStatus {
    pub paused: bool,
    pub stopped_all: bool,
    pub session_id: String,
    pub active_sessions: usize,
    pub target_stopped: bool,
    pub stopped_targets: Vec<StoppedTargetStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focus_guard: Option<FocusGuardStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub foreground_policy: Option<ForegroundPolicyStatus>,
    pub changeable_by: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoppedTargetStatus {
    pub key: String,
    pub name: String,
    pub sessions: Vec<String>,
}

#[derive(Default)]
struct State {
    paused: bool,
    stopped_all: bool,
    sessions: HashSet<String>,
    stopped: HashMap<String, StoppedTarget>,
}

struct StoppedTarget {
    name: String,
    sessions: HashSet<String>,
}

#[derive(Default)]
pub(crate) struct OperatorState {
    state: Mutex<State>,
}

impl OperatorState {
    pub(crate) fn overview(&self) -> OperatorStatus {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        snapshot(&state, "", None)
    }
    pub(crate) fn require_allowed(
        &self,
        session_id: &str,
        target_key: Option<&str>,
    ) -> Result<(), EngineError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.sessions.insert(session_id.to_string());
        if state.paused {
            return Err(EngineError::OperatorPaused);
        }
        if target_key.is_some_and(|key| {
            state
                .stopped
                .get(key)
                .is_some_and(|target| target.sessions.contains(session_id))
        }) {
            return Err(EngineError::AppStoppedByUser);
        }
        Ok(())
    }

    /// Only the final no-replace recording link may bypass a recorded explicit Stop.
    /// Native identity/privacy/permission checks run before this short critical section.
    pub(crate) fn with_recording_publication(
        &self,
        session_id: &str,
        target_key: Option<&str>,
        explicit_stop: bool,
        commit: impl FnOnce() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.paused && !(explicit_stop && state.stopped_all) {
            return Err(EngineError::OperatorPaused);
        }
        if !explicit_stop
            && target_key.is_some_and(|key| {
                state
                    .stopped
                    .get(key)
                    .is_some_and(|target| target.sessions.contains(session_id))
            })
        {
            return Err(EngineError::AppStoppedByUser);
        }
        commit()
    }
    pub(crate) fn apply(&self, command: OperatorCommand) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match command {
            OperatorCommand::Pause => {
                state.paused = true;
                state.stopped_all = false;
            }
            OperatorCommand::Resume => {
                state.paused = false;
                state.stopped_all = false;
            }
            OperatorCommand::StopAll => {
                state.paused = true;
                state.stopped_all = true;
            }
            OperatorCommand::StopTarget { key, name } => {
                let key: String = key.chars().take(4_096).collect();
                if key.is_empty() {
                    return;
                }
                let sessions = state.sessions.clone();
                if sessions.is_empty() {
                    state.stopped.remove(&key);
                } else {
                    state.stopped.insert(
                        key,
                        StoppedTarget {
                            name: name.chars().take(120).collect(),
                            sessions,
                        },
                    );
                }
            }
            OperatorCommand::SetForegroundPolicy { .. } => {}
        }
    }

    pub(crate) fn status(&self, session_id: &str, target_key: Option<&str>) -> OperatorStatus {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.sessions.insert(session_id.to_string());
        snapshot(&state, session_id, target_key)
    }

    pub(crate) fn turn_ended(&self, session_id: &str) -> OperatorStatus {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.sessions.remove(session_id);
        state.stopped.retain(|_, target| {
            target.sessions.remove(session_id);
            !target.sessions.is_empty()
        });
        snapshot(&state, session_id, None)
    }
}

fn snapshot(state: &State, session_id: &str, target_key: Option<&str>) -> OperatorStatus {
    let mut stopped_targets = state
        .stopped
        .iter()
        .map(|(key, target)| {
            let mut sessions = target.sessions.iter().cloned().collect::<Vec<_>>();
            sessions.sort();
            StoppedTargetStatus {
                key: key.clone(),
                name: target.name.clone(),
                sessions,
            }
        })
        .collect::<Vec<_>>();
    stopped_targets.sort_by(|left, right| left.key.cmp(&right.key));
    OperatorStatus {
        paused: state.paused,
        stopped_all: state.stopped_all,
        session_id: session_id.to_string(),
        active_sessions: state.sessions.len(),
        target_stopped: target_key.is_some_and(|key| {
            state
                .stopped
                .get(key)
                .is_some_and(|target| target.sessions.contains(session_id))
        }),
        stopped_targets,
        focus_guard: None,
        foreground_policy: None,
        changeable_by:
            "the user in the app; MCP callers can only read status and end their session"
                .to_string(),
    }
}
