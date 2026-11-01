use super::actions::{StepOutcome, contract_focus};
use super::{fail, flag, text};
use crate::*;
use serde_json::{Value, json};
impl LocalEngine {
    pub(super) fn workflow_lifecycle_step(
        &self,
        step: &Value,
        options: &Value,
        control: &RequestControl,
        focus_sink: &mut Vec<Value>,
    ) -> Result<StepOutcome, EngineError> {
        let kind = text(step, "do");
        let expected = self.prepare_workflow_expectation(step, None, options, control)?;
        let response = if kind == "launch" {
            let launch = &step["launch"];
            let app = launch["bundlePath"]
                .as_str()
                .or(launch["path"].as_str())
                .unwrap_or(text(step, "app"));
            let request:EngineRequest=serde_json::from_value(json!({"method":"start_app","app":app,"open":launch["open"],"onAgentDesk":flag(launch,"onAgentDesk",false),"placement":launch["placement"],"summary":workflow_summary(step,options)})).map_err(|_|fail("workflow_invalid","Invalid saved launch options"))?;
            self.handle_controlled(request, TraceContext::root(), control.clone())?
        } else {
            let target = AppTarget::Query {
                query: text(step, "app").into(),
            };
            let mut args = step["window"]["args"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            let mut operation = if kind == "activate" {
                "activate".to_owned()
            } else {
                text(&step["window"], "operation").to_owned()
            };
            if operation == "move_to_agent_display" {
                let topology = self
                    .desktop
                    .read(DesktopReadOptions::Topology { limit: 200 }, control)?;
                let display = topology["agentDisplay"].as_u64().ok_or_else(|| {
                    fail(
                        "no_agent_display",
                        "There is no display away from the user's focus display",
                    )
                })?;
                operation = "move_to_display".into();
                args.insert("displayId".into(), json!(display));
            }
            let snapshot = self.system_read(SystemReadOptions::App { target }, control)?;
            let id = snapshot.observation_id.as_ref().ok_or_else(|| {
                fail(
                    "stale_observation",
                    "No fresh lifecycle authority was issued",
                )
            })?;
            if kind == "window" {
                let title = step["window"]["title"].as_str().filter(|s| !s.is_empty());
                let wanted = args.get("windowId");
                let mut windows = snapshot
                    .windows
                    .iter()
                    .filter(|w| {
                        if let Some(title) = title {
                            w.title == title
                        } else {
                            wanted.is_none_or(|id| {
                                id.as_str().is_some_and(|id| id == w.id)
                                    || id
                                        .as_u64()
                                        .is_some_and(|id| Some(id) == w.window_id.map(u64::from))
                            })
                        }
                    })
                    .collect::<Vec<_>>();
                if windows.is_empty() && snapshot.windows.len() == 1 {
                    windows.push(&snapshot.windows[0]);
                }
                let [window] = windows.as_slice() else {
                    return Err(fail(
                        if windows.is_empty() {
                            "window_not_found"
                        } else {
                            "target_ambiguous"
                        },
                        "Saved window action needs one freshly identified app window",
                    ));
                };
                args.insert("windowId".into(), json!(window.id));
            }
            if matches!(operation.as_str(), "enter_full_screen" | "exit_full_screen") {
                args.insert("enabled".into(), json!(operation == "enter_full_screen"));
                args.entry("allowSpaceSwitch").or_insert(json!(false));
                operation = "fullscreen".into();
            }
            args.insert("observationId".into(), json!(id));
            args.insert("action".into(), json!(operation));
            let request: SystemActionOptions = serde_json::from_value(Value::Object(args))
                .map_err(|_| fail("workflow_invalid", "Invalid saved window action options"))?;
            self.workflow_dispatch(EngineRequest::SystemAction(request), step, options, control)?
        };
        let focus_guard_events = contract_focus(&response);
        focus_sink.extend(focus_guard_events.clone());
        match &response{
            EngineResponse::StartApp(result) if result["status"]=="dispatched"=>{if result["agentDesk"].get("error").is_some(){return Err(EngineError::Remote{code:"launch_placement_unconfirmed".into(),message:"The launch was dispatched but Agent Desk placement was not confirmed; observe and do not replay".into(),outcome:Outcome::Unknown});}},
            EngineResponse::SystemAction(SystemActionResult{confirmed:true,..})=>{},
            EngineResponse::ActionContract(result) if result["confirmed"]==true=>{},
            _=>return Err(EngineError::Remote{code:"action_failed".into(),message:"Lifecycle input was dispatched but its outcome was not confirmed; observe and do not replay".into(),outcome:Outcome::Unknown}),
        }
        Ok(StepOutcome {
            resolved: None,
            effect: None,
            verified: self.finish_workflow_expectation(expected, control)?,
            focus_guard_events,
        })
    }
}
fn workflow_summary(step: &Value, options: &Value) -> String {
    let line = step["label"]
        .as_str()
        .or(step["summary"].as_str())
        .unwrap_or(text(step, "do"));
    if text(options, "summary").is_empty() {
        line.chars().take(200).collect()
    } else {
        format!("{}: {line}", text(options, "summary"))
            .chars()
            .take(200)
            .collect()
    }
}
