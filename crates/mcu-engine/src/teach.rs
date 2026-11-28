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
impl LocalEngine {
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
            let _cleanup = self.consume_teach_panel_on_drop(&id, control.session_id());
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
