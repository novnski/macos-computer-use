pub(super) use super::compiler::{compiled, finalize};
use super::{fail, flag, storage, text};
use crate::*;
use serde_json::{Value, json};
pub(super) struct Recording {
    name: String,
    options: Value,
    started: String,
    pub(super) drafts: Vec<Value>,
    notes: Vec<String>,
    last_before: Vec<ObservedElement>,
}
pub(crate) struct Candidate {
    pub(crate) step: Value,
    before: Vec<ObservedElement>,
}
pub(super) fn target(rows: &[ObservedElement], row: &ObservedElement) -> Value {
    let name = row
        .title
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(row.description.as_deref().filter(|s| !s.is_empty()))
        .or(row.text.as_deref())
        .unwrap_or("");
    let mut path = Vec::new();
    let mut current = Some(row);
    let mut window = String::new();
    for _ in 0..34 {
        let Some(item) = current else {
            break;
        };
        if item.role.as_deref() == Some("AXWindow") {
            window = item.title.clone().unwrap_or_default();
            break;
        }
        let siblings = rows
            .iter()
            .filter(|r| r.parent_id == item.parent_id && r.role == item.role)
            .collect::<Vec<_>>();
        let index = siblings.iter().position(|r| r.id == item.id).unwrap_or(0);
        path.push(json!({"role":item.role,"subrole":item.subrole,"identifier":item.identifier,"name":item.title.as_deref().or(item.description.as_deref()),"index":index}));
        current = item
            .parent_id
            .as_ref()
            .and_then(|id| rows.iter().find(|r| &r.id == id));
    }
    path.reverse();
    json!({"window":{"title":window},"role":row.role,"subrole":row.subrole,"identifier":row.identifier,"name":name,"nameSource":if row.title.as_deref()==Some(name){"title"}else{"description"},"text":row.text.as_deref().or(row.title.as_deref()),"path":path})
}
fn point_target(rows: &[ObservedElement], point: &Value) -> Option<Value> {
    let x = point["x"].as_f64().or(point[0].as_f64())?;
    let y = point["y"].as_f64().or(point[1].as_f64())?;
    let row = rows
        .iter()
        .filter(|r| {
            r.frame
                .is_some_and(|f| x >= f.x && y >= f.y && x <= f.x + f.width && y <= f.y + f.height)
        })
        .max_by_key(|r| r.depth)?;
    if row.identifier.is_some()
        || !super::resolve::name(row).is_empty()
            && !matches!(
                row.role.as_deref(),
                Some("AXGroup" | "AXWindow" | "AXApplication")
            )
    {
        return Some(target(rows, row));
    }
    let window = rows.iter().find(|r| {
        r.role.as_deref() == Some("AXWindow")
            && r.frame
                .is_some_and(|f| x >= f.x && y >= f.y && x <= f.x + f.width && y <= f.y + f.height)
    })?;
    let frame = window.frame?;
    Some(
        json!({"window":{"title":window.title},"point":{"x":x-frame.x,"y":y-frame.y},"fragile":true}),
    )
}
fn action(response: &EngineResponse) -> Option<&ActionResult> {
    match response {
        EngineResponse::CompatibilityAction(v)
        | EngineResponse::Press(v)
        | EngineResponse::PressKey(v)
        | EngineResponse::MenuInvoke(v)
        | EngineResponse::Click(v)
        | EngineResponse::MovePointer(v)
        | EngineResponse::Scroll(v)
        | EngineResponse::Drag(v)
        | EngineResponse::AxAction(v)
        | EngineResponse::SetValue(v)
        | EngineResponse::SelectText(v)
        | EngineResponse::InsertText(v)
        | EngineResponse::TypeText(v) => Some(v),
        _ => None,
    }
}
fn conditions(before: &[ObservedElement], after: &[ObservedElement], step: &Value) -> Value {
    let mut output = Vec::new();
    let mut acted = Value::Null;
    for row in after.iter().filter(|r| !r.secure) {
        let old = before.iter().find(|r| {
            r.identity_hash == row.identity_hash
                || (r.identifier.is_some() && r.identifier == row.identifier && r.role == row.role)
        });
        if old.is_some_and(|old| old.value == row.value && old.title == row.title) {
            continue;
        }
        if row.value.as_deref().unwrap_or("").is_empty() {
            continue;
        }
        if row.identifier == step["target"]["identifier"].as_str().map(str::to_owned)
            && row.identifier.is_some()
        {
            acted = json!({"value":row.value});
            continue;
        }
        if output.len() < 8
            && (row.identifier.is_some() || row.role.as_deref() == Some("AXStaticText"))
        {
            output.push(json!({"kind":"element","state":"appears","match":{"identifier":row.identifier,"role":row.role,"value":row.value,"exact":true}}));
        }
    }
    if output.is_empty() && acted.is_null() {
        Value::Null
    } else {
        json!({"conditions":output,"target":acted})
    }
}
impl LocalEngine {
    pub(super) fn workflow_record(
        &self,
        name: &str,
        args: &Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        storage::check_name(name)?;
        let mut recordings = self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if recordings.contains_key(control.session_id()) {
            return Err(fail(
                "workflow_recording_active",
                "A recording is already active in this session",
            ));
        }
        if !flag(args, "overwrite", false) {
            match storage::load(name) {
                Ok(_) => return Err(fail("workflow_exists", "Workflow already exists")),
                Err(e) if e.code() == "workflow_not_found" => {}
                Err(e) => return Err(e),
            }
        }
        recordings.insert(
            control.session_id().into(),
            Recording {
                name: name.into(),
                options: args.clone(),
                started: chrono::Utc::now().to_rfc3339(),
                drafts: Vec::new(),
                notes: Vec::new(),
                last_before: Vec::new(),
            },
        );
        Ok(
            json!({"recording":true,"name":name,"directory":storage::directory(),"message":"Recording this session's dispatched native actions; observe after actions, then stop to compile."}),
        )
    }
    pub(super) fn workflow_status(&self, control: &RequestControl) -> Value {
        let recordings = self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        recordings.get(control.session_id()).map_or_else(||json!({"recording":false,"directory":storage::directory()}),|r|json!({"recording":true,"name":r.name,"steps":r.drafts.len(),"notes":r.notes.len(),"startedAt":r.started}))
    }
    pub(super) fn workflow_stop(
        &self,
        args: &Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        let recording = self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(control.session_id())
            .ok_or_else(|| fail("workflow_not_recording", "Nothing is being recorded"))?;
        if !flag(args, "save", true) {
            return Ok(
                json!({"discarded":true,"name":recording.name,"steps":recording.drafts.len()}),
            );
        }
        if recording.drafts.is_empty() {
            return Err(fail(
                "workflow_empty",
                "No dispatched native action was recorded",
            ));
        }
        let workflow = finalize(
            &recording.name,
            recording.drafts,
            &recording.options,
            "session",
            recording.notes,
        )?;
        let saved = storage::save(
            &workflow,
            flag(&recording.options, "overwrite", false) || flag(args, "overwrite", false),
        )?;
        Ok(compiled(&workflow, &saved))
    }
    pub(crate) fn workflow_prepare(
        &self,
        request: &EngineRequest,
        control: &RequestControl,
    ) -> Option<Candidate> {
        if !self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(control.session_id())
        {
            return None;
        }
        let mut wire = serde_json::to_value(request).ok()?;
        if let EngineRequest::SystemAction(options) = request {
            let authority = self
                .system_authorities
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&options.observation_id)
                .cloned()?;
            let app = authority.snapshot.app.as_ref()?;
            let mut step = json!({"app":app.bundle_id.as_deref().unwrap_or(&app.name)});
            match &options.action {
                SystemAction::Start => {
                    step["do"] = json!("launch");
                    step["launch"] = json!({"bundlePath":authority.launch.as_ref()?.path});
                }
                SystemAction::Activate => step["do"] = json!("activate"),
                _ => {
                    step["do"] = json!("window");
                    let mut args = serde_json::to_value(&options.action).ok()?;
                    let operation = args.as_object_mut()?.remove("action")?;
                    step["window"] = json!({"operation":operation,"args":args});
                }
            }
            return Some(Candidate {
                step,
                before: Vec::new(),
            });
        }
        if let EngineRequest::MenuInvoke(options) = request {
            let observation = self
                .guarded_observe(
                    ObserveOptions::bounded(options.target.clone(), 2000, 32),
                    control,
                )
                .ok()?;
            return Some(Candidate {
                step: json!({"do":"menu","app":observation.app.bundle_id.as_deref().unwrap_or(&observation.app.name),"menuPath":options.path}),
                before: observation.elements,
            });
        }
        if wire["method"] == "compatibility_wait" {
            let target: AppTarget = serde_json::from_value(wire["target"].clone()).ok()?;
            let app = native::resolve_target(&target).ok()?;
            return Some(Candidate {
                step: json!({"do":"wait","app":app.bundle_id.as_deref().unwrap_or(&app.name),"conditions":wire["conditions"],"mode":wire["mode"],"timeoutMs":wire["timeoutMs"]}),
                before: Vec::new(),
            });
        }
        if wire["method"] == "compatibility_action" {
            let operation = wire["operation"].clone();
            let target = wire["target"].clone();
            let kind = match text(&operation, "kind") {
                "key" => "press_key",
                "hover" => "move_pointer",
                other => other,
            }
            .to_owned();
            if let Some(values) = operation.as_object() {
                for (key, value) in values {
                    if key != "kind" {
                        wire[key] = value.clone();
                    }
                }
            }
            if let Some(id) = target.get("elementId") {
                wire["elementId"] = id.clone();
            }
            if target["kind"] == "point" {
                wire["x"] = target["x"].clone();
                wire["y"] = target["y"].clone();
            }
            wire["method"] = json!(kind);
        }
        let method = text(&wire, "method");
        let id = wire["observationId"].as_str()?;
        let stored = self.observation_store().get(id).ok()?;
        let row = wire["elementId"]
            .as_str()
            .and_then(|id| stored.elements.iter().find(|e| e.id == id))
            .or_else(|| stored.elements.iter().find(|e| e.focused == Some(true)));
        let kind = match method {
            "press" | "click" => "click",
            "ax_action" => "secondary_action",
            "set_value" => "set_value",
            "type_text" | "insert_text" => "type_text",
            "paste" => "paste",
            "press_key" => "press_key",
            "select_text" => "select_text",
            "scroll" => "scroll",
            "drag" => "drag",
            "menu_invoke" => "menu",
            _ => return None,
        };
        let mut step = json!({"do":kind,"app":stored.app.bundle_id.as_deref().unwrap_or(&stored.app.name),"options":{}});
        if let Some(row) = row {
            step["target"] = target(&stored.elements, row);
            if row.secure {
                step["secret"] = json!(true);
            }
        }
        if wire.get("x").is_some() && wire.get("y").is_some() {
            step["target"] = point_target(&stored.elements, &wire)?;
        }
        for key in ["key", "action", "button", "count", "menuPath"] {
            if let Some(v) = wire.get(key) {
                step[key] = v.clone();
            }
        }
        if kind == "menu" {
            step["menuPath"] = wire.get("path").cloned().unwrap_or(Value::Null);
        }
        if ["set_value", "type_text", "paste", "select_text"].contains(&kind)
            && !flag(&step, "secret", false)
        {
            step["value"] = wire.get("text").cloned().unwrap_or(Value::Null);
        }
        if kind == "scroll" {
            step["scroll"] = json!({"direction":wire["direction"],"amount":wire["amount"]});
        }
        if kind == "drag" {
            // Only persist semantic endpoints, never desktop coordinates.
            if let Some(points) = wire["points"].as_array() {
                for (index, key) in [(0, "target"), (points.len().saturating_sub(1), "to")] {
                    let point = &points[index];
                    if let Some(r) = point["elementId"]
                        .as_str()
                        .and_then(|id| stored.elements.iter().find(|e| e.id == id))
                    {
                        step[key] = target(&stored.elements, r);
                    } else if let Some(target) = point_target(&stored.elements, point) {
                        step[key] = target;
                    }
                }
            }
            if step.get("to").is_none() {
                return None;
            }
        }
        for key in [
            "mode",
            "overwrite",
            "disableSubstitutions",
            "delivery",
            "textRoute",
            "format",
        ] {
            if let Some(v) = wire.get(key) {
                step["options"][key] = v.clone();
            }
        }
        Some(Candidate {
            step,
            before: stored.elements,
        })
    }
    pub(crate) fn workflow_finished(
        &self,
        candidate: Option<Candidate>,
        request: &EngineRequest,
        result: &Result<EngineResponse, EngineError>,
        control: &RequestControl,
    ) {
        let mut recordings = self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(recording) = recordings.get_mut(control.session_id()) else {
            return;
        };
        if let Some(mut candidate) = candidate {
            match result {
                Ok(response)
                    if action(response).is_some_and(|a| a.dispatched)
                        || matches!(
                            response,
                            EngineResponse::SystemAction(SystemActionResult {
                                confirmed: true,
                                ..
                            })
                        )
                        || (text(&candidate.step, "do") == "wait"
                            && serde_json::to_value(response)
                                .ok()
                                .is_some_and(|v| v["data"]["matched"] == true)) =>
                {
                    if recording.drafts.len() >= 500 {
                        if !recording
                            .notes
                            .iter()
                            .any(|n| n == "Recording stopped at the 500 step limit")
                        {
                            recording
                                .notes
                                .push("Recording stopped at the 500 step limit".into());
                        }
                        return;
                    }
                    if let Some(action) = action(response) {
                        if action.post_read_error.is_some() {
                            recording.notes.push(
                            "Dispatched action had an uncertain successor; inspect before replay"
                                .into(),
                        );
                        }
                        if let Some(after) = &action.elements {
                            let expectation = conditions(&candidate.before, after, &candidate.step);
                            if !expectation.is_null() {
                                candidate.step["expect"] = expectation;
                            }
                        }
                    }
                    recording.last_before = candidate.before;
                    recording.drafts.push(candidate.step);
                }
                Err(error) if error.outcome() == mcu_protocol::Outcome::Unknown => {
                    recording.notes.push(format!(
                        "{}: uncertain input was not compiled; inspect before replay",
                        error.code()
                    ))
                }
                _ => {}
            }
        } else if let Ok(EngineResponse::Observe(observation)) = result {
            if let Some(last) = recording.drafts.last_mut() {
                let expectation = conditions(&recording.last_before, &observation.elements, last);
                if !expectation.is_null() {
                    last["expect"] = expectation;
                }
            }
        } else if crate::is_native_mutation(request)
            && !matches!(request, EngineRequest::SavedWorkflow(_))
        {
            if recording.notes.len() < 50 {
                recording.notes.push(format!(
                    "{} was not recorded",
                    crate::engine_operation(request)
                ));
            }
        }
    }
}
