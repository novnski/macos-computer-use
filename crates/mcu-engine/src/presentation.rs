//! Bounded metadata for operator presentation. Never records input, titles, URLs or pixels.
pub use crate::activity_types::{
    ActivityEntry, ActivityTask, activity_entry_json, activity_timestamp, activity_today_ms, now_ms,
};
use crate::{
    ElementFrame, EngineError, EngineRequest, EngineResponse, LocalEngine, RequestControl,
};
use futures::channel::mpsc::{self, Receiver, Sender};
use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::Instant,
};
struct Pending {
    entry: ActivityEntry,
    started: Instant,
}
#[derive(Default)]
struct State {
    entries: VecDeque<Pending>,
    // The app owns retention and disk writes; this is its latest bounded readback only.
    retained_activity: Option<Vec<ActivityEntry>>,
    in_flight: HashMap<String, String>,
    tasks: HashMap<String, ActivityTask>,
    listeners: Vec<Sender<()>>,
}
#[derive(Default)]
pub(crate) struct Presentation {
    state: Mutex<State>,
    pub(crate) power: crate::activity_power::PowerState,
    pub(crate) feedback: Mutex<serde_json::Value>,
    pub(crate) setup_requested: std::sync::atomic::AtomicBool,
    pub(crate) ui: crate::operator_ui::OperatorUiState,
}
impl Presentation {
    fn changed(state: &mut State) {
        state
            .listeners
            .retain_mut(|sender| match sender.try_send(()) {
                Ok(()) => true,
                Err(error) => error.is_full(),
            });
    }
    pub fn subscribe(&self) -> Receiver<()> {
        let (sender, receiver) = mpsc::channel(1);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.listeners.push(sender);
        Self::changed(&mut state);
        receiver
    }
    pub fn snapshot(&self) -> Vec<ActivityEntry> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entries
            .iter()
            .map(|row| row.entry.clone())
            .collect()
    }
    fn begin(&self, entry: ActivityEntry) -> String {
        let id = entry.id.clone();
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.tasks.len() >= 256
            && !state.tasks.contains_key(&entry.session)
            && let Some(oldest) = state
                .tasks
                .values()
                .min_by_key(|t| (t.in_flight > 0, t.last_request_ms))
                .map(|t| t.session.clone())
        {
            state.tasks.remove(&oldest);
        }
        let task = state
            .tasks
            .entry(entry.session.clone())
            .or_insert_with(|| ActivityTask {
                session: entry.session.clone(),
                client: entry.client.clone(),
                started_ms: entry.started_ms,
                last_request_ms: entry.started_ms,
                in_flight: 0,
                app_pid: entry.app_pid,
                app_name: entry.app_name.clone(),
                target_key: entry.target_key.clone(),
                display_requested: false,
                operation: entry.operation.clone(),
            });
        task.last_request_ms = entry.started_ms;
        task.operation.clone_from(&entry.operation);
        if matches!(entry.state.as_str(), "waiting" | "acting") {
            task.in_flight = task.in_flight.saturating_add(1);
        }
        if entry.app_pid.is_some() {
            task.app_pid = entry.app_pid;
            task.app_name = entry.app_name.clone();
            task.target_key = entry.target_key.clone();
        }
        if matches!(entry.state.as_str(), "waiting" | "acting") {
            state.in_flight.insert(id.clone(), entry.session.clone());
        }
        while state.entries.len() >= 2048 {
            state.entries.pop_front();
        }
        state.entries.push_back(Pending {
            entry,
            started: Instant::now(),
        });
        Self::changed(&mut state);
        id
    }
    fn state(&self, id: &str, value: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(row) = state.entries.iter_mut().find(|row| row.entry.id == id)
            && row.entry.state == "waiting"
        {
            row.entry.state = value.into();
        }
        Self::changed(&mut state);
    }
    fn finish(&self, id: &str, result: &Result<EngineResponse, EngineError>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut completed = state
            .in_flight
            .remove(id)
            .map(|session| (session, None, None, None));
        if let Some(row) = state.entries.iter_mut().find(|row| row.entry.id == id) {
            row.entry.duration_ms =
                row.started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
            let (phase, delivery) = match result {
                Ok(
                    EngineResponse::Press(r)
                    | EngineResponse::CompatibilityAction(r)
                    | EngineResponse::PressKey(r)
                    | EngineResponse::MenuInvoke(r)
                    | EngineResponse::Click(r)
                    | EngineResponse::MovePointer(r)
                    | EngineResponse::Scroll(r)
                    | EngineResponse::Drag(r)
                    | EngineResponse::AxAction(r)
                    | EngineResponse::SetValue(r)
                    | EngineResponse::SelectText(r)
                    | EngineResponse::InsertText(r)
                    | EngineResponse::TypeText(r),
                ) => {
                    row.entry.effect = r.effect.as_ref().map(|effect| {
                        match effect.kind {
                            crate::ActionEffectKind::Changed => "changed",
                            crate::ActionEffectKind::Unchanged => "unchanged",
                        }
                        .into()
                    });
                    if r.dispatched
                        && let Some(route) = &r.pointer_route
                    {
                        if row.entry.window_id != Some(route.window_id) {
                            row.entry.window_bounds = None;
                        }
                        row.entry.window_id = Some(route.window_id);
                        row.entry.target = Some(ElementFrame {
                            x: route.point.x,
                            y: route.point.y,
                            width: 0.,
                            height: 0.,
                        });
                    }
                    row.entry.app_pid = Some(r.app.pid);
                    row.entry.app_name = Some(
                        r.app
                            .name
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(120)
                            .collect(),
                    );
                    if r.late_action.is_some() || r.outcome.as_deref() == Some("unknown") {
                        // The AX request was attempted, but the effect is not confirmed.
                        // Keep only allowlisted metadata, never the AX error or target content.
                        row.entry.effect = None;
                        ("interrupted", "unknown")
                    } else if r.dispatched {
                        ("finished", "delivered_unverified")
                    } else {
                        ("finished", "not_delivered")
                    }
                }
                Ok(EngineResponse::SystemAction(r)) => {
                    if r.confirmed {
                        ("finished", "confirmed")
                    } else {
                        ("finished", "unknown")
                    }
                }
                Ok(
                    EngineResponse::ActionContract(value)
                    | EngineResponse::NativeBatch(value)
                    | EngineResponse::SavedWorkflow(value),
                ) if value["outcome"] == "unknown"
                    || value["lateAction"].is_object()
                    || value["error"]["outcome"] == "unknown"
                    || matches!(value["status"].as_str(), Some("uncertain" | "unconfirmed")) =>
                {
                    row.entry.effect = None;
                    ("interrupted", "unknown")
                }
                Ok(_) => ("finished", "delivered_unverified"),
                Err(error) => {
                    row.entry.error_code = Some(error.code().to_owned());
                    (
                        "failed",
                        if matches!(error.outcome(), mcu_protocol::Outcome::Unknown) {
                            "unknown"
                        } else {
                            "not_delivered"
                        },
                    )
                }
            };
            if row.entry.state != "stopped" {
                row.entry.state = phase.into();
            }
            row.entry.delivery = delivery.into();
            completed = Some((
                row.entry.session.clone(),
                row.entry.app_pid,
                row.entry.app_name.clone(),
                row.entry.target_key.clone(),
            ));
        }
        if let Some((session, pid, name, key)) = completed
            && let Some(task) = state.tasks.get_mut(&session)
        {
            task.in_flight = task.in_flight.saturating_sub(1);
            task.last_request_ms = now_ms();
            if pid.is_some() {
                task.app_pid = pid;
                task.app_name = name;
                task.target_key = key;
            }
        }
        Self::changed(&mut state);
    }
    pub(crate) fn recording(&self, status: &crate::RecordingStatus, owner: &str) {
        if std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() == Ok("off") {
            return;
        }
        let id = format!("recording:{}", status.recording_id);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(row) = state.entries.iter_mut().find(|row| row.entry.id == id) {
            row.entry.state = status.state.clone();
            row.entry.duration_ms =
                row.started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
            row.entry.error_code = status.error_code.clone();
            row.entry.delivery = if status.path.is_some() {
                "private_artifact_finalized"
            } else if status.state == "failed" || status.state == "cancelled" {
                "discarded"
            } else {
                "capturing"
            }
            .into();
        } else {
            while state.entries.len() >= 2048 {
                state.entries.pop_front();
            }
            state.entries.push_back(Pending {
                started: Instant::now(),
                entry: ActivityEntry {
                    id,
                    session: owner.chars().take(160).collect(),
                    client: "MCP client".into(),
                    summary: None,
                    thumbnail: None,
                    effect: None,
                    window_id: None,
                    operation: "recording".into(),
                    state: status.state.clone(),
                    started_ms: now_ms(),
                    duration_ms: 0,
                    app_pid: Some(status.app.pid),
                    app_name: Some(
                        status
                            .app
                            .name
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(120)
                            .collect(),
                    ),
                    target_key: status.app.bundle_id.clone(),
                    target: None,
                    window_bounds: None,
                    delivery: "capturing".into(),
                    error_code: None,
                },
            });
        }
        Self::changed(&mut state);
    }
    pub fn stop(&self, session: Option<&str>, target: Option<&str>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.tasks.retain(|_, task| {
            !(session.is_none_or(|s| task.session == s)
                && target.is_none_or(|t| task.target_key.as_deref() == Some(t)))
        });
        for row in &mut state.entries {
            if session.is_none_or(|s| row.entry.session == s)
                && target.is_none_or(|t| row.entry.target_key.as_deref() == Some(t))
            {
                row.entry.target = None;
                if matches!(row.entry.state.as_str(), "waiting" | "acting") {
                    row.entry.state = "stopped".into();
                }
            }
        }
        Self::changed(&mut state);
    }
    pub fn clear(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.entries.clear();
        Self::changed(&mut state);
    }
    pub(crate) fn display_request(&self, session: &str, on: bool) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(task) = state.tasks.get_mut(session) {
            task.display_requested = on;
        }
        Self::changed(&mut state);
    }
}
include!("presentation_engine.inc.rs");
