//! Session-owned anchored instructions. Only the local operator app can answer a panel.
use crate::saved_workflow::{fail, number, text};
use crate::*;
use serde_json::{Value, json};
mod anchor;
mod control;
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeachRequest {
    pub app: String,
    pub steps: Vec<Value>,
    #[serde(default)]
    pub capture: bool,
    #[serde(default)]
    pub summary: Option<String>,
}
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
pub(crate) struct PanelCleanup<'a> {
    pub(crate) engine: &'a LocalEngine,
    pub(crate) id: &'a str,
    pub(crate) session: &'a str,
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
            return Err(fail(
                "teach_busy",
                "This session already has an active instruction panel",
            ));
        }
        if panels.len() >= 128 {
            return Err(fail(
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
                return Err(fail(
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
            .ok_or_else(|| fail("teach_not_found", "No panel has that id in this session"))?;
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
    pub(crate) fn run_teach(
        &self,
        request: TeachRequest,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        if request.steps.is_empty() || request.steps.len() > 20 {
            return Err(fail("invalid_teach_step", "Teach takes 1-20 steps"));
        }
        for step in &request.steps {
            if text(step, "explanation").trim().is_empty()
                || text(step, "explanation").chars().count() > 2000
                || ["title", "nextPreview"]
                    .iter()
                    .any(|k| text(step, k).chars().count() > 2000)
                || step["actions"].as_array().is_some_and(|a| a.len() > 20)
            {
                return Err(fail(
                    "invalid_teach_step",
                    "Invalid explanation, title, preview or action count",
                ));
            }
        }
        let mut result = json!({"status":"completed","completed":0,"total":request.steps.len(),"steps":[],"focus":{"frontmostChanged":false,"workerBecameActive":false,"panelBecameKey":false}});
        let mut results = Vec::new();
        let mut last = None;
        for (index, step) in request.steps.iter().enumerate() {
            control.check_before_dispatch()?;
            let (observation, anchor, window_id, highlight, source) = self.teach_anchor(
                &request.app,
                step.get("anchor").unwrap_or(&Value::Null),
                control,
            )?;
            self.require_operator(control, &observation.app)?;
            let id = Uuid::new_v4().to_string();
            let shown = self.show_teach_panel(
                TeachPanelRequest {
                    id: id.clone(),
                    session_id: control.session_id().into(),
                    app_pid: observation.app.pid,
                    anchor,
                    window_id,
                    highlight,
                    title: text(step, "title").into(),
                    explanation: text(step, "explanation").into(),
                    next_preview: text(step, "nextPreview").into(),
                    step: if request.steps.len() > 1 {
                        format!("Step {} of {}", index + 1, request.steps.len())
                    } else {
                        String::new()
                    },
                    next_label: if index + 1 == request.steps.len() {
                        "Done"
                    } else {
                        "Next"
                    }
                    .into(),
                    exit_label: "Exit".into(),
                    timeout_ms: number(step, "timeoutMs", 600000).clamp(1000, 3600000),
                    kind: "teach".into(),
                },
                control,
            )?;
            self.observation_store().retire(&observation.observation_id);
            let _cleanup = PanelCleanup {
                engine: self,
                id: &id,
                session: control.session_id(),
            };
            let answer = loop {
                if let Err(e) = control
                    .check_before_dispatch()
                    .and_then(|()| self.require_operator(control, &observation.app))
                {
                    break json!({"state":if e.code()=="operator_paused"{"operator_paused"}else if e.code()=="app_stopped_by_user"{"app_stopped_by_user"}else{"cancelled"}});
                }
                let answer = self.poll_teach_panel(&id, control.session_id())?;
                for (key, source_key) in [
                    ("panelBecameKey", "panelIsKey"),
                    ("workerBecameActive", "workerIsActive"),
                ] {
                    if answer[source_key] == true {
                        result["focus"][key] = json!(true);
                    }
                }
                if answer["frontmostPid"] != shown["frontmostPid"] {
                    result["focus"]["frontmostChanged"] = json!(true);
                }
                if answer["state"] != "waiting" {
                    break answer;
                }
                std::thread::sleep(Duration::from_millis(30));
            };
            self.remove_teach_panel(&id, control.session_id());
            self.wait_teach_panel_closed(&id, control.session_id(), control)?;
            let mut row = json!({"index":index+1,"pressed":answer["state"],"answeredAfterMs":answer["answeredAfterMs"],"shown":shown});
            row["shown"]["anchorSource"] = json!(source);
            if answer["state"] != "next" {
                result["status"] = json!(if answer["state"] == "exit" {
                    "exited"
                } else {
                    answer["state"].as_str().unwrap_or("cancelled")
                });
                if answer["state"] == "exit" {
                    result["exitedAtStep"] = json!(index + 1);
                }
                results.push(row);
                break;
            }
            result["completed"] = json!(index + 1);
            if let Some(actions) = step["actions"].as_array().filter(|a| !a.is_empty()) {
                let actions = actions
                    .iter()
                    .enumerate()
                    .map(|(i, a)| {
                        let mut a = a.clone();
                        a["id"] = json!(i + 1);
                        if a.get("app").is_none() {
                            a["app"] = json!(request.app);
                        }
                        a
                    })
                    .collect::<Vec<_>>();
                let report = self.replay_workflow(
                    &actions,
                    "teach",
                    &json!({"summary":request.summary}),
                    control,
                )?;
                let ok = report["ok"] == true;
                row["actions"] = report;
                if !ok {
                    result["status"] = json!("action_failed");
                    results.push(row);
                    break;
                }
            }
            results.push(row);
            last = Some(self.guarded_observe(
                ObserveOptions::bounded(
                    AppTarget::Query {
                        query: request.app.clone(),
                    },
                    2000,
                    32,
                ),
                control,
            )?);
        }
        result["steps"] = json!(results);
        if let Some(observation) = last {
            result["state"] = json!({"observationId":observation.observation_id,"text":summarize(&observation),"observation":observation});
        }
        if request.capture && result["status"] == "completed" {
            let screenshot = self
                .guarded_capture(
                    CaptureOptions {
                        target: AppTarget::Query { query: request.app },
                        window_id: None,
                    },
                    control,
                )
                .and_then(|capture| {
                    let mut response = EngineResponse::Capture(capture);
                    if control.artifact_output() {
                        self.detach_capture_artifact(&mut response, control)?;
                    }
                    let EngineResponse::Capture(capture) = response else {
                        unreachable!("capture preparation preserves its response variant");
                    };
                    serde_json::to_value(capture)
                        .map_err(|_| fail("capture_failed", "Cannot encode teach screenshot"))
                });
            match screenshot {
                Ok(image) => result["screenshot"] = image,
                Err(error) if control.artifact_output() => {
                    // Optional image failure does not undo or repeat completed Teach actions.
                    result["captureError"] =
                        json!({"code":error.code(),"message":error.to_string(),"replay":false});
                    result["requiresObservation"] = json!(true);
                }
                Err(error) => result["captureError"] = json!({"code":error.code()}),
            }
        }
        Ok(result)
    }
}
fn summarize(observation: &Observation) -> String {
    let mut output = format!(
        "{} ({}) observation {}:\n",
        observation.app.name,
        observation.app.bundle_id.as_deref().unwrap_or(""),
        observation.observation_id
    );
    // Names and values are JSON-quoted like observation text lines, so a name with spaces can
    // never be read as part of the value.
    let quoted = |value: &str| {
        serde_json::to_string(&value.chars().take(200).collect::<String>()).unwrap_or_default()
    };
    for row in observation.elements.iter().take(150) {
        let name = saved_workflow::resolve::name(row);
        output.push_str(&format!(
            "{}[{}] {}{}{}\n",
            "  ".repeat(row.depth.min(32)),
            row.id,
            row.role.as_deref().unwrap_or(""),
            if name.is_empty() {
                String::new()
            } else {
                format!(" {}", quoted(name))
            },
            row.value
                .as_deref()
                .map(|v| format!(" value={}", quoted(v)))
                .unwrap_or_default()
        ));
    }
    output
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
