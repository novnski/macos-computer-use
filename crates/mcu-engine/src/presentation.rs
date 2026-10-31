//! Bounded metadata for operator presentation. Never records input, titles, URLs or pixels.
use crate::{
    ElementFrame, EngineError, EngineRequest, EngineResponse, LocalEngine, RequestControl,
};
use futures::channel::mpsc::{self, Receiver, Sender};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntry {
    pub id: String,
    pub session: String,
    #[serde(default)]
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
    pub delivery: String,
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<String>,
}
/// App-owned task presence, separate from retained action history. Never serialized to disk.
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
}
struct Pending {
    entry: ActivityEntry,
    started: Instant,
}
#[derive(Default)]
struct State {
    entries: VecDeque<Pending>,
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
}
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u128::from(u64::MAX)) as u64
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
            });
        task.last_request_ms = entry.started_ms;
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
                    row.entry.app_pid = Some(r.app.pid);
                    row.entry.app_name = Some(
                        r.app
                            .name
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(120)
                            .collect(),
                    );
                    if r.dispatched {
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
impl LocalEngine {
    pub fn operator_hide_cursors(&self) {
        let mut state = self
            .presentation
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for row in &mut state.entries {
            row.entry.target = None;
        }
        Presentation::changed(&mut state);
    }
    pub fn operator_take_setup_request(&self) -> bool {
        self.presentation
            .setup_requested
            .swap(false, std::sync::atomic::Ordering::AcqRel)
    }
    pub(crate) fn record_browser_activity(
        &self,
        pid: i32,
        operation: String,
        delivery: String,
        session: &str,
    ) -> Result<(), EngineError> {
        if ![
            "browser.new_tab",
            "browser.close",
            "browser.goto",
            "browser.back",
            "browser.forward",
            "browser.reload",
            "browser.click",
            "browser.fill",
            "browser.type",
            "browser.select",
            "browser.check",
            "browser.uncheck",
            "browser.scroll",
            "browser.mark",
            "browser.name_session",
            "browser.resolve_dialog",
            "browser.download",
            "browser.keypress",
            "browser.clipboard_write",
        ]
        .contains(&operation.as_str())
            || !["not_delivered", "delivered_unverified", "unknown"].contains(&delivery.as_str())
            || pid <= 0
        {
            return Err(EngineError::InvalidInput("invalid browser feedback".into()));
        }
        let row = ActivityEntry {
            id: uuid::Uuid::new_v4().to_string(),
            session: session.into(),
            client: "MCP client".into(),
            summary: None,
            operation,
            state: if delivery == "unknown" {
                "failed"
            } else if delivery == "not_delivered" {
                "refused"
            } else {
                "finished"
            }
            .into(),
            started_ms: now_ms(),
            duration_ms: 0,
            app_pid: Some(pid),
            app_name: Some("Browser".into()),
            target_key: None,
            target: None,
            window_bounds: None,
            delivery,
            error_code: None,
            thumbnail: None,
        };
        self.presentation.begin(row);
        Ok(())
    }
    pub fn activity_snapshot(&self) -> Vec<ActivityEntry> {
        self.presentation.snapshot()
    }
    pub(crate) fn session_activity(&self, session: &str, limit: usize) -> Vec<ActivityEntry> {
        self.activity_snapshot()
            .into_iter()
            .filter(|row| row.session == session)
            .rev()
            .take(limit.min(500))
            .map(|mut row| {
                row.target = None;
                row.window_bounds = None;
                row
            })
            .collect()
    }
    pub fn operator_activity_tasks(&self) -> Vec<ActivityTask> {
        self.presentation
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .tasks
            .values()
            .cloned()
            .collect()
    }
    pub fn subscribe_activity(&self) -> Receiver<()> {
        self.presentation.subscribe()
    }
    /// Operator-only local API: intentionally absent from EngineRequest and MCP.
    pub fn refresh_presentation(&self) {
        let mut state = self
            .presentation
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Presentation::changed(&mut state);
    }
    pub fn clear_activity(&self) {
        self.presentation.clear();
    }
    pub(crate) fn presentation_begin(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Option<String> {
        if matches!(request, EngineRequest::BrowserClipboard { .. }) {
            return None;
        }
        if std::env::var("MACOS_COMPUTER_USE_ACTIVITY").as_deref() == Ok("off")
            || !crate::is_native_mutation(request)
        {
            return None;
        }
        let target = match request {
            EngineRequest::CompatibilityAction(x) => Some((x.observation_id.as_str(), None)),
            EngineRequest::Batch(x) | EngineRequest::Workflow(x) => {
                Some((x.observation_id.as_str(), None))
            }
            EngineRequest::Press(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::Click(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::MovePointer(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::Scroll(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::AxAction(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::SetValue(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::SelectText(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::InsertText(x) => {
                Some((x.observation_id.as_str(), Some(x.element_id.as_str())))
            }
            EngineRequest::PressKey(x) => x.observation_id.as_deref().map(|id| (id, None)),
            EngineRequest::TypeText(x) => Some((x.observation_id.as_str(), None)),
            EngineRequest::Drag(x) => Some((x.observation_id.as_str(), None)),
            _ => None,
        };
        let (pid, name, key, bounds, window_bounds) = target
            .and_then(|(id, element_id)| {
                let store = self.observation_store();
                let stored = store
                    .active
                    .get(id)
                    .filter(|row| row.created.elapsed() <= store.ttl)?;
                let element = element_id
                    .and_then(|id| stored.elements.iter().find(|e| e.id == id))
                    .or_else(|| stored.elements.iter().find(|e| e.focused == Some(true)));
                let mut ancestor = element;
                let mut window_bounds = None;
                for _ in 0..34 {
                    let Some(row) = ancestor else {
                        break;
                    };
                    if row.role.as_deref() == Some("AXWindow") {
                        window_bounds = row.frame;
                        break;
                    }
                    ancestor = row
                        .parent_id
                        .as_ref()
                        .and_then(|id| stored.elements.iter().find(|e| e.id == *id));
                }
                Some((
                    Some(stored.app.pid),
                    Some(
                        stored
                            .app
                            .name
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(120)
                            .collect(),
                    ),
                    stored.app.bundle_id.clone(),
                    element.and_then(|e| e.frame),
                    window_bounds,
                ))
            })
            .unwrap_or((None, None, None, None, None));
        let entry = ActivityEntry {
            id: uuid::Uuid::new_v4().to_string(),
            session: control.session_id().chars().take(160).collect(),
            client: control.activity_client().unwrap_or("MCP client").to_owned(),
            summary: control.activity_summary().map(str::to_owned),
            operation: crate::engine_operation(request)
                .trim_start_matches("engine.")
                .into(),
            state: "waiting".into(),
            started_ms: now_ms(),
            duration_ms: 0,
            app_pid: pid,
            app_name: name,
            target_key: key,
            target: bounds,
            window_bounds,
            delivery: "pending".into(),
            error_code: None,
            thumbnail: None,
        };
        Some(self.presentation.begin(entry))
    }
    pub(crate) fn presentation_acting(&self, id: Option<&str>) {
        if let Some(id) = id {
            self.presentation.state(id, "acting");
        }
    }
    pub(crate) fn presentation_finish(
        &self,
        id: Option<&str>,
        result: &Result<EngineResponse, EngineError>,
    ) {
        if let Some(id) = id {
            self.presentation.finish(id, result);
        }
    }
}
