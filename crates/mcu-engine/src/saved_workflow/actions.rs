use super::resolve::Resolved;
use super::{fail, flag, number, text};
use crate::*;
use serde_json::{Value, json};
pub(super) struct StepOutcome {
    pub(super) resolved: Option<Resolved>,
    pub(super) effect: Option<String>,
    pub(super) verified: bool,
    pub(super) focus_guard_events: Vec<Value>,
}
pub(crate) fn response_action(
    engine: &LocalEngine,
    response: EngineResponse,
    control: &RequestControl,
) -> Result<ActionResult, EngineError> {
    let (action, unknown) = match response {
        EngineResponse::ActionContract(mut value) => {
            let unknown = value["outcome"] == "unknown";
            if unknown && let Some(id) = value["observationId"].as_str() {
                engine.discard_perception_publication(
                    id,
                    value["screenshot"]["captureId"].as_str(),
                    control,
                );
            }
            value["effect"] = Value::Null;
            let action = serde_json::from_value(value)
                .map_err(|_| fail("workflow_invalid", "Invalid action contract response"))?;
            (action, unknown)
        }
        EngineResponse::CompatibilityAction(a)
        | EngineResponse::SecondaryAction(a)
        | EngineResponse::ScrollTo(a)
        | EngineResponse::Press(a)
        | EngineResponse::Click(a)
        | EngineResponse::PressKey(a)
        | EngineResponse::MenuInvoke(a)
        | EngineResponse::MovePointer(a)
        | EngineResponse::Scroll(a)
        | EngineResponse::Drag(a)
        | EngineResponse::AxAction(a)
        | EngineResponse::SetValue(a)
        | EngineResponse::SelectText(a)
        | EngineResponse::InsertText(a)
        | EngineResponse::TypeText(a) => (a, false),
        _ => {
            return Err(fail(
                "workflow_invalid",
                "Action returned a mismatched response",
            ));
        }
    };
    ensure_successor(engine, &action, unknown, control)?;
    Ok(action)
}
impl LocalEngine {
    pub(super) fn workflow_dispatch(
        &self,
        request: EngineRequest,
        step: &Value,
        options: &Value,
        control: &RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        let line = step["label"]
            .as_str()
            .or(step["summary"].as_str())
            .unwrap_or(text(step, "do"));
        let summary = if text(options, "summary").is_empty() {
            line.to_owned()
        } else {
            format!("{}: {}", text(options, "summary"), line)
        };
        let mut common = json!({"summary":summary});
        if step["expect"].is_object() {
            common["settleMs"] = json!(0);
        }
        let wrapper: EngineRequest = serde_json::from_value(
            json!({"method":"action_contract","request":request,"options":common}),
        )
        .map_err(|_| fail("workflow_invalid", "Invalid action contract"))?;
        self.handle_controlled(wrapper, TraceContext::root(), control.clone())
    }
    pub(crate) fn workflow_native_action(
        &self,
        request: EngineRequest,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        match request {
            EngineRequest::CompatibilityAction(o) => self.compatibility_action(o, control),
            EngineRequest::Press(o) => self.observed_action(
                &o.observation_id,
                &o.element_id,
                ObservedAction::Press,
                control,
            ),
            EngineRequest::Click(o) => self.observed_click(o, control),
            EngineRequest::MovePointer(o) => self.observed_move_pointer(o, control),
            EngineRequest::Scroll(o) => self.observed_scroll(o, control),
            EngineRequest::Drag(o) => self.observed_drag(o, control),
            EngineRequest::AxAction(o) => {
                self.observed_action(&o.observation_id, &o.element_id, o.action, control)
            }
            EngineRequest::SetValue(o) => {
                self.observed_set_value(&o.observation_id, &o.element_id, &o.text, control)
            }
            EngineRequest::SelectText(o) => self.observed_select_text(&o, control),
            EngineRequest::InsertText(o) => self.observed_insert_text(&o, control),
            EngineRequest::TypeText(o) => self.observed_type_text(&o, control),
            EngineRequest::PressKey(o) => self.press_key_request(o, control),
            EngineRequest::MenuInvoke(o) => self.menu_invoke_request(o, control),
            _ => Err(fail(
                "invalid_step",
                "Only native input actions are allowed in a batch step",
            )),
        }
    }
    pub(super) fn workflow_step_action(
        &self,
        step: &Value,
        options: &Value,
        control: &RequestControl,
        focus_sink: &mut Vec<Value>,
    ) -> Result<StepOutcome, EngineError> {
        let kind = text(step, "do");
        let app = AppTarget::Query {
            query: text(step, "app").into(),
        };
        if ["launch", "activate", "window"].contains(&kind) {
            return self.workflow_lifecycle_step(step, options, control, focus_sink);
        }
        if kind == "menu" {
            let observation =
                self.guarded_observe(ObserveOptions::bounded(app.clone(), 2000, 32), control)?;
            let stored = self.observation_store().get(&observation.observation_id)?;
            self.interventions.validate(&stored.intervention)?;
            let path = step["menuPath"]
                .as_array()
                .ok_or_else(|| fail("workflow_invalid", "Menu path is required"))?
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| fail("workflow_invalid", "Menu path must contain strings"))
                })
                .collect::<Result<Vec<_>, _>>()?;
            self.observation_store().retire(&observation.observation_id);
            let expected = self.prepare_workflow_expectation(step, None, options, control)?;
            let response = self.workflow_dispatch(
                EngineRequest::MenuInvoke(MenuInvokeOptions { target: app, path }),
                step,
                options,
                control,
            )?;
            let effect = contract_effect(&response);
            let focus_guard_events = contract_focus(&response);
            focus_sink.extend(focus_guard_events.clone());
            response_action(self, response, control)?;
            return Ok(StepOutcome {
                resolved: None,
                effect,
                verified: self.finish_workflow_expectation(expected, control)?,
                focus_guard_events,
            });
        }
        let mut resolved = if step["target"].is_object() {
            Some(self.resolve_workflow_target(
                step,
                &step["target"],
                options,
                control,
                focus_sink,
            )?)
        } else {
            None
        };
        let observation = match &resolved {
            Some(r) => r.observation.clone(),
            None => self.guarded_observe(ObserveOptions::bounded(app, 2000, 32), control)?,
        };
        let element = resolved.as_ref().and_then(|r| r.element.as_ref());
        let id = element.map(|r| r.id.clone()).unwrap_or_default();
        let mut wire = json!({"observationId":observation.observation_id,"elementId":id});
        if let Some(extra) = step["options"].as_object() {
            for (key, value) in extra {
                wire[key] = value.clone();
            }
        }
        let method = match kind {
            "click" => {
                wire["button"] = json!(step["button"].as_str().unwrap_or("left"));
                wire["count"] = json!(number(step, "count", 1));
                wire["durationMs"] = json!(0);
                if let Some(r) = resolved
                    .as_ref()
                    .filter(|r| r.visual_id.is_some() || r.point.is_some())
                {
                    let target = if let Some(id) = &r.visual_id {
                        json!({"kind":"visual","visualId":id})
                    } else {
                        let [x, y] = r.point.expect("filtered");
                        json!({"kind":"point","x":x,"y":y,"windowId":r.window_id})
                    };
                    wire = json!({"observationId":observation.observation_id,"target":target,"operation":{"kind":"click","button":step["button"].as_str().unwrap_or("left"),"count":number(step,"count",1),"durationMs":0,"delivery":"background","pointerRoute":"auto"}});
                    "compatibility_action"
                } else if text(&wire, "button") == "left"
                    && number(&wire, "count", 1) == 1
                    && element.is_some_and(|r| r.actions.iter().any(|a| a == "AXPress"))
                {
                    wire = json!({"observationId":observation.observation_id,"elementId":id});
                    "press"
                } else {
                    "click"
                }
            }
            "set_value" => "set_value",
            "type_text" | "paste" => {
                let focused = observation
                    .elements
                    .iter()
                    .filter(|r| r.focused == Some(true))
                    .collect::<Vec<_>>();
                if let Some(element) = element
                    && (focused.len() != 1 || focused[0].id != element.id)
                {
                    return Err(fail(
                        "focus_mismatch",
                        "The focused control differs from the recorded text target",
                    ));
                }
                let _ = wire.as_object_mut().map(|o| o.remove("elementId"));
                wire["text"] = step["value"].clone();
                if !id.is_empty() {
                    wire["expectedElementId"] = json!(id);
                }
                if kind == "paste" {
                    wire = json!({"observationId":observation.observation_id,"target":{"kind":"focused"},"operation":{"kind":"paste","text":step["value"],"format":step["options"]["format"].as_str().unwrap_or("text"),"delivery":step["options"]["delivery"].as_str().unwrap_or("background")}});
                    "compatibility_action"
                } else {
                    "type_text"
                }
            }
            "press_key" => {
                wire = json!({"observationId":observation.observation_id,"target":null,"key":step["key"],"durationMs":0,"delivery":step["options"]["delivery"].as_str().unwrap_or("background")});
                "press_key"
            }
            "secondary_action" => {
                wire["action"] = json!(match text(step, "action") {
                    "press" => "AXPress",
                    "increment" => "AXIncrement",
                    "decrement" => "AXDecrement",
                    action => action,
                });
                "secondary_action"
            }
            "select_text" => {
                wire["text"] = step["value"].clone();
                wire["prefix"] = step["selection"]["prefix"].clone();
                wire["suffix"] = step["selection"]["suffix"].clone();
                wire["selection"] =
                    json!(step["selection"]["selection"].as_str().unwrap_or("text"));
                "select_text"
            }
            "scroll" => {
                let scroll = &step["scroll"];
                wire["direction"] = json!(scroll["direction"].as_str().unwrap_or("down"));
                wire["amount"] = json!(number(scroll, "amount", 500));
                "scroll"
            }
            "scroll_to" => {
                wire = json!({"observationId":observation.observation_id,"elementId":id});
                if let Some(options) = step["scroll"].as_object() {
                    for (key, value) in options {
                        if !value.is_null() {
                            wire[key] = value.clone();
                        }
                    }
                }
                if wire.get("pages").is_none() {
                    wire["pages"] = json!(1);
                }
                if wire.get("strategy").is_none() {
                    wire["strategy"] = json!("auto");
                }
                "scroll_to"
            }
            "drag" => {
                let [x, y] = super::resolve::target_point(&observation, &step["target"])?;
                let [to_x, to_y] = super::resolve::target_point(&observation, &step["to"])?;
                wire = json!({"observationId":observation.observation_id,"points":[{"x":x,"y":y},{"x":to_x,"y":to_y}],"delivery":"background"});
                "drag"
            }
            _ => return Err(fail("workflow_invalid", "Unsupported workflow action")),
        };
        let invalid = || {
            fail(
                "workflow_invalid",
                "Action options do not match the native contract",
            )
        };
        let request = if method == "set_value" {
            EngineRequest::SetValue(SetValueOptions {
                observation_id: observation.observation_id.clone(),
                element_id: id.to_owned(),
                text: step["value"].as_str().ok_or_else(invalid)?.to_owned(),
            })
        } else {
            wire["method"] = json!(method);
            serde_json::from_value(wire).map_err(|_| invalid())?
        };
        let expected = self.prepare_workflow_expectation(step, element, options, control)?;
        let response = self.workflow_dispatch(request, step, options, control);
        let effect = response.as_ref().ok().and_then(contract_effect);
        let mut focus_guard_events = response
            .as_ref()
            .ok()
            .map(contract_focus)
            .unwrap_or_default();
        if let Some(resolved) = &resolved {
            focus_guard_events.extend(resolved.focus_guard_events.clone());
        }
        focus_sink.extend(
            response
                .as_ref()
                .ok()
                .map(contract_focus)
                .unwrap_or_default(),
        );
        let action = match response {
            Ok(response) => response_action(self, response, control)?,
            Err(error)
                if [
                    "stale_observation",
                    "element_changed",
                    "unknown_element",
                    "element_not_observed",
                ]
                .contains(&error.code())
                    && flag(options, "retrySafeRefusal", true) =>
            {
                // One new resolution is allowed only for refusals guaranteeing no input was sent.
                let mut retry = options.clone();
                retry["retrySafeRefusal"] = json!(false);
                return self.workflow_step_action(step, &retry, control, focus_sink);
            }
            Err(error) => return Err(error),
        };
        if let Some(r) = resolved.as_mut() {
            if let Some(id) = action.observation_id.clone() {
                r.observation.observation_id = id;
            }
            if let Some(rows) = action.elements.clone() {
                r.observation.elements = rows;
            }
        }
        Ok(StepOutcome {
            resolved,
            effect,
            verified: self.finish_workflow_expectation(expected, control)?,
            focus_guard_events,
        })
    }
}
fn contract_effect(response: &EngineResponse) -> Option<String> {
    serde_json::to_value(response).ok()?["data"]["effect"]["kind"]
        .as_str()
        .map(str::to_owned)
}
pub(super) fn contract_focus(response: &EngineResponse) -> Vec<Value> {
    serde_json::to_value(response)
        .ok()
        .and_then(|v| v["data"]["focusGuardEvents"].as_array().cloned())
        .unwrap_or_default()
}
fn ensure_successor(
    engine: &LocalEngine,
    action: &ActionResult,
    contract_unknown: bool,
    control: &RequestControl,
) -> Result<(), EngineError> {
    if action.late_action.is_some()
        || action.outcome.as_deref() == Some("unknown")
        || contract_unknown
    {
        if let Some(id) = &action.observation_id {
            engine.discard_perception_publication(id, None, control);
        }
        return Err(EngineError::Structured {
            code: if action.late_action.is_some() {
                "accessibility_action_outcome_unknown"
            } else {
                "workflow_action_outcome_unknown"
            }
            .into(),
            message: "Input delivery remains unconfirmed; observe and do not replay".into(),
            details: json!({"outcome":"unknown","replay":false,"postDispatch":action.dispatched,"requiresObservation":true,"lateAction":action.late_action.as_ref()}),
        });
    }
    if action.post_read_error.is_some() || action.truncated == Some(true) {
        if let Some(id) = &action.observation_id {
            engine.discard_perception_publication(id, None, control);
        }
        return Err(EngineError::Remote {
            code: action
                .post_read_error
                .clone()
                .unwrap_or_else(|| "successor_read_incomplete".into()),
            message:
                "Input was dispatched but its successor is uncertain; observe and do not replay"
                    .into(),
            outcome: Outcome::Unknown,
        });
    }
    Ok(())
}
