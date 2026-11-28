//! Session-owned teaching and demonstration panels. Consumption and native close are acknowledged separately.
use crate::*;
use serde_json::{Value, json};
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeachPanelRequest {
    pub id: String,
    pub session_id: String,
    pub app_pid: i32,
    pub anchor: ElementFrame,
    pub window_id: Option<u32>,
    pub highlight: bool,
    pub title: String,
    pub explanation: String,
    pub next_preview: String,
    pub step: String,
    pub next_label: String,
    pub exit_label: String,
    pub timeout_ms: u64,
    pub kind: String,
}
struct Panel {
    request: TeachPanelRequest,
    started: Instant,
    answer: Option<String>,
    answered_after_ms: Option<u64>,
    panel_key: bool,
    worker_active: bool,
    presentation: Option<Value>,
    consumed: bool,
    ui_closed: bool,
    last_poll: Instant,
}
#[derive(Default)]
pub(crate) struct TeachState {
    panels: Mutex<HashMap<String, Panel>>,
}
struct PanelCleanup<'a> {
    engine: &'a LocalEngine,
    id: &'a str,
    session: &'a str,
}
impl Drop for PanelCleanup<'_> {
    fn drop(&mut self) {
        self.engine.remove_teach_panel(self.id, self.session);
    }
}
impl TeachState {
    pub(crate) fn has_ownership_for_session(&self, session: &str) -> bool {
        self.panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(|p| p.request.session_id == session && (p.answer.is_none() || !p.ui_closed))
    }
    pub(crate) fn has_ownership(&self) -> bool {
        self.panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(|p| p.answer.is_none() || !p.ui_closed)
    }
    pub(crate) fn close_session(&self, session: &str, reason: &str) {
        let mut panels = self
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for panel in panels
            .values_mut()
            .filter(|p| p.request.session_id == session)
        {
            if panel.answer.is_none() {
                panel.answer = Some(reason.into());
                panel.answered_after_ms = Some(panel.started.elapsed().as_millis() as u64);
            }
            panel.consumed = true;
        }
        panels.retain(|_, p| !(p.consumed && p.ui_closed));
    }
    pub(crate) fn close_all(&self, reason: &str) {
        let mut panels = self
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for panel in panels.values_mut() {
            if panel.answer.is_none() {
                panel.answer = Some(reason.into());
            }
        }
    }
}
impl LocalEngine {
    pub(crate) fn consume_teach_panel_on_drop<'a>(
        &'a self,
        id: &'a str,
        session: &'a str,
    ) -> impl Drop + 'a {
        PanelCleanup {
            engine: self,
            id,
            session,
        }
    }
    pub fn pending_teach_panels(&self) -> Vec<TeachPanelRequest> {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for panel in panels.values_mut() {
            expire_panel(panel);
        }
        panels
            .values()
            .filter(|p| p.answer.is_none())
            .map(|p| p.request.clone())
            .collect()
    }
    pub fn answer_teach_panel(&self, id: &str, session: &str, choice: &str) -> bool {
        if !["next", "exit", "cancelled", "closed", "timeout"].contains(&choice) {
            return false;
        }
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(panel) = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session && p.answer.is_none())
        else {
            return false;
        };
        panel.answer = Some(choice.into());
        panel.answered_after_ms = Some(panel.started.elapsed().as_millis() as u64);
        drop(panels);
        self.refresh_presentation();
        true
    }
    pub fn report_teach_panel_focus(
        &self,
        id: &str,
        session: &str,
        panel_is_key: bool,
        worker_is_active: bool,
    ) {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(panel) = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session)
        {
            panel.panel_key |= panel_is_key;
            panel.worker_active |= worker_is_active;
        }
    }
    pub(crate) fn show_teach_panel(
        &self,
        request: TeachPanelRequest,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if panels
            .values()
            .any(|p| p.request.session_id == request.session_id && p.answer.is_none())
        {
            return Err(refused(
                "teach_busy",
                "This session already has an active instruction panel",
            ));
        }
        if panels.len() >= 128 {
            return Err(refused(
                "teach_busy",
                "Too many instruction panels are retained",
            ));
        }
        let id = request.id.clone();
        let session = request.session_id.clone();
        let mut shown = json!({"teachId":request.id,"kind":request.kind,"anchor":request.anchor,"windowId":request.window_id,"highlightAnchor":request.highlight,"timeoutMs":request.timeout_ms,"frontmostPid":native::applications()?.frontmost.map(|a|a.pid)});
        panels.insert(
            request.id.clone(),
            Panel {
                request,
                started: Instant::now(),
                answer: None,
                answered_after_ms: None,
                panel_key: false,
                worker_active: false,
                presentation: None,
                consumed: false,
                ui_closed: false,
                last_poll: Instant::now(),
            },
        );
        drop(panels);
        self.refresh_presentation();
        let started = Instant::now();
        loop {
            if let Err(error) = control.check_before_dispatch() {
                self.remove_teach_panel(&id, &session);
                return Err(error);
            }
            let presentation = self
                .teach
                .panels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&id)
                .and_then(|p| p.presentation.clone());
            if let Some(presentation) = presentation {
                if let Some(fields) = presentation.as_object() {
                    for (key, value) in fields {
                        shown[key] = value.clone();
                    }
                }
                return Ok(shown);
            }
            if started.elapsed() >= Duration::from_secs(10) {
                self.remove_teach_panel(&id, &session);
                return Err(refused(
                    "teach_unavailable",
                    "The operator app did not acknowledge a visible anchored panel",
                ));
            }
            std::thread::sleep(Duration::from_millis(15));
        }
    }
    pub(crate) fn poll_teach_panel(&self, id: &str, session: &str) -> Result<Value, EngineError> {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let panel = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session)
            .ok_or_else(|| refused("teach_not_found", "No panel has that id in this session"))?;
        expire_panel(panel);
        panel.last_poll = Instant::now();
        if panel.answer.is_none()
            && panel.started.elapsed() >= Duration::from_millis(panel.request.timeout_ms)
        {
            panel.answer = Some("timeout".into());
            panel.answered_after_ms = Some(panel.started.elapsed().as_millis() as u64);
        }
        Ok(
            json!({"teachId":id,"state":panel.answer.as_deref().unwrap_or("waiting"),"elapsedMs":panel.started.elapsed().as_millis() as u64,"answeredAfterMs":panel.answered_after_ms,"panelIsKey":panel.panel_key,"workerIsActive":panel.worker_active,"frontmostPid":native::applications()?.frontmost.map(|a|a.pid)}),
        )
    }
    pub(crate) fn remove_teach_panel(&self, id: &str, session: &str) {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if panels
            .get(id)
            .is_some_and(|p| p.request.session_id == session)
        {
            let panel = panels.get_mut(id).expect("checked");
            panel.consumed = true;
            if panel.answer.is_none() {
                panel.answer = Some("closed".into());
            }
            if panel.ui_closed || panel.presentation.is_none() {
                panels.remove(id);
            }
        }
        drop(panels);
        self.refresh_presentation();
        self.session_cleanup_changed(session);
    }
    pub(crate) fn wait_teach_panel_closed(
        &self,
        id: &str,
        session: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let started = Instant::now();
        loop {
            control.check_before_dispatch()?;
            let closing = self
                .teach
                .panels
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(id)
                .is_some_and(|p| p.request.session_id == session && !p.ui_closed);
            if !closing {
                return Ok(());
            }
            if started.elapsed() > Duration::from_secs(3) {
                return Err(refused(
                    "teach_cleanup_pending",
                    "The operator app has not acknowledged closing the instruction panel",
                ));
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    pub fn acknowledge_teach_panel_closed(&self, id: &str, session: &str) -> bool {
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(panel) = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session && p.answer.is_some())
        else {
            return false;
        };
        panel.ui_closed = true;
        if panel.consumed {
            panels.remove(id);
        }
        drop(panels);
        self.refresh_presentation();
        self.session_cleanup_changed(session);
        true
    }
    /// Actual native UI readback, supplied only by the operator app after the panel is visible.
    pub fn report_teach_panel_presentation(
        &self,
        id: &str,
        session: &str,
        presentation: Value,
    ) -> bool {
        let valid = |value: &Value| {
            serde_json::from_value::<ElementFrame>(value.clone())
                .ok()
                .is_some_and(|f| {
                    [f.x, f.y, f.width, f.height].iter().all(|n| n.is_finite())
                        && f.width > 0.0
                        && f.height > 0.0
                })
        };
        if !valid(&presentation["panel"]["frame"])
            || !valid(&presentation["buttons"]["next"])
            || !valid(&presentation["buttons"]["exit"])
        {
            return false;
        }
        let mut panels = self
            .teach
            .panels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(panel) = panels
            .get_mut(id)
            .filter(|p| p.request.session_id == session && p.answer.is_none())
        else {
            return false;
        };
        panel.panel_key |= presentation["panelIsKey"] == true;
        panel.worker_active |= presentation["workerIsActive"] == true;
        if panel.presentation.is_none() {
            panel.started = Instant::now();
            panel.last_poll = Instant::now();
        }
        // The operator app reports on every presentation pass and that pass wakes on this signal.
        // Refreshing for an unchanged report would spin its main-thread loop and starve AppKit.
        let changed = panel.presentation.as_ref() != Some(&presentation);
        panel.presentation = Some(presentation);
        drop(panels);
        if changed {
            self.refresh_presentation();
        }
        true
    }
}
fn expire_panel(panel: &mut Panel) {
    if panel.answer.is_some() || panel.presentation.is_none() {
        return;
    }
    let reason = if panel.started.elapsed() >= Duration::from_millis(panel.request.timeout_ms) {
        Some("timeout")
    } else if panel.presentation.is_some() && panel.last_poll.elapsed() > Duration::from_secs(5) {
        Some("abandoned")
    } else {
        None
    };
    if let Some(reason) = reason {
        panel.answer = Some(reason.into());
        panel.answered_after_ms = Some(panel.started.elapsed().as_millis() as u64);
    }
}
