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
    last_before_app: Option<RunningApplication>,
}
impl Recording {
    fn note(&mut self, text: String) {
        if self.notes.len() < 50 && !self.notes.contains(&text) {
            self.notes.push(text);
        }
    }
}
pub(crate) struct Candidate {
    pub(crate) step: Value,
    before: Vec<ObservedElement>,
    before_app: Option<RunningApplication>,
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
    let index = path.first().and_then(|v| v["index"].as_u64()).unwrap_or(0);
    if !path.is_empty() {
        path.remove(0);
    }
    path.reverse();
    json!({"window":{"title":window},"role":row.role,"subrole":row.subrole,"identifier":row.identifier,"name":name,"nameSource":if row.title.as_deref()==Some(name){"title"}else if row.description.as_deref()==Some(name){"description"}else if row.role.as_deref()==Some("AXStaticText")&&!name.is_empty(){"value"}else{"none"},"text":row.text.as_deref().or(row.title.as_deref()),"path":path,"index":index})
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
fn action(response: &EngineResponse) -> Option<std::borrow::Cow<'_, ActionResult>> {
    match response {
        EngineResponse::CompatibilityAction(v)
        | EngineResponse::ObservationMenu(v)
        | EngineResponse::SecondaryAction(v)
        | EngineResponse::ScrollTo(v)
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
        | EngineResponse::TypeText(v) => Some(std::borrow::Cow::Borrowed(v)),
        EngineResponse::ActionContract(value) => {
            let mut value = value.clone();
            value["effect"] = Value::Null;
            serde_json::from_value(value)
                .ok()
                .map(std::borrow::Cow::Owned)
        }
        _ => None,
    }
}
fn uncertain_recording_response(response: &EngineResponse) -> bool {
    matches!(response, EngineResponse::ActionContract(value) if value["outcome"] == "unknown")
        || action(response).is_some_and(|result| {
            result.late_action.is_some() || result.outcome.as_deref() == Some("unknown")
        })
}
mod difference;
use self::difference::{conditions, same_observation_scope, same_recorded_app};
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
                last_before_app: None,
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
        self.session_cleanup_changed(control.session_id());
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
        let uncertain = match result {
            Ok(response) => uncertain_recording_response(response),
            Err(error) => {
                error.outcome() == mcu_protocol::Outcome::Unknown
                    && crate::is_native_mutation(request)
            }
        };
        if uncertain {
            // A later read must not attribute this unknown effect to an earlier valid step.
            recording.last_before.clear();
            recording.last_before_app = None;
            recording.note("Uncertain input was not compiled; inspect before replay".into());
            return;
        }
        if let Err(error) = result
            && crate::is_native_mutation(request)
            && !matches!(
                request,
                EngineRequest::SavedWorkflow(_) | EngineRequest::NativeBatch(_)
            )
        {
            // Record only the stable code, never the error text or submitted value.
            let raw = error.code();
            let code = if !raw.is_empty()
                && raw.len() <= 64
                && raw
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            {
                raw
            } else {
                "action_refused"
            };
            recording.last_before.clear();
            recording.last_before_app = None;
            recording.note(format!("{code}: refused action was not recorded"));
            return;
        }
        if let Some(mut candidate) = candidate {
            match result {
                Ok(response)
                    if action(response).is_some_and(|a| a.dispatched)
                        || matches!(response,EngineResponse::StartApp(value) if value["status"]=="dispatched")
                        || matches!(response,EngineResponse::ActionContract(value) if value["confirmed"]==true)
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
                            recording.note("Recording stopped at the 500 step limit".into());
                        }
                        return;
                    }
                    if let Some(action) = action(response) {
                        if action.post_read_error.is_some() {
                            recording.note(
                            "Dispatched action had an uncertain successor; inspect before replay"
                                .into(),
                        );
                        }
                        if let Some(after) = &action.elements
                            && !action.requires_observation
                            && action.observation_id.is_some()
                            && action.truncated == Some(false)
                            && action.post_read_error.is_none()
                            && action
                                .intervention
                                .as_ref()
                                .is_some_and(|status| status.available && !status.requires_requery)
                            && same_observation_scope(
                                candidate.before_app.as_ref(),
                                &action.app,
                                &candidate.before,
                                after,
                            )
                        {
                            let expectation = conditions(&candidate.before, after, &candidate.step);
                            if !expectation.is_null() {
                                candidate.step["expect"] = expectation;
                            }
                        }
                    }
                    if let EngineResponse::StartApp(value) = response {
                        if let Some(app) =
                            value["app"]["bundleId"].as_str().filter(|s| !s.is_empty())
                        {
                            candidate.step["app"] = json!(app);
                        }
                        if value["agentDesk"].get("error").is_some() {
                            recording.note("The launch was dispatched but Agent Desk placement was not confirmed".into());
                        }
                    }
                    if action(response).is_some_and(|action| {
                        action.requires_observation || action.post_read_error.is_some()
                    }) {
                        // A later look is not a causal successor for an unconfirmed action.
                        recording.last_before.clear();
                        recording.last_before_app = None;
                    } else {
                        recording.last_before = candidate.before;
                        recording.last_before_app = candidate.before_app;
                    }
                    recording.drafts.push(candidate.step);
                }
                Err(error) if error.outcome() == mcu_protocol::Outcome::Unknown => {
                    recording.note(format!(
                        "{}: uncertain input was not compiled; inspect before replay",
                        error.code()
                    ))
                }
                Ok(EngineResponse::SystemAction(result)) if !result.confirmed => {
                    recording.last_before.clear();
                    recording.last_before_app = None;
                    recording.note("Unconfirmed lifecycle input was not compiled; observe before deciding what to do".into());
                }
                Ok(EngineResponse::ActionContract(value))
                    if value.get("confirmed").is_some() && value["confirmed"] != true =>
                {
                    recording.last_before.clear();
                    recording.last_before_app = None;
                    recording.note("Unconfirmed lifecycle input was not compiled; observe before deciding what to do".into());
                }
                _ => {
                    recording.last_before.clear();
                    recording.last_before_app = None;
                }
            }
        } else if !matches!(request, EngineRequest::ObserveRefresh { .. })
            && let Ok(response) = result
            && let Some(observation) = observed(response)
        {
            if !recording.last_before.is_empty()
                && recording
                    .last_before_app
                    .as_ref()
                    .is_some_and(|app| same_recorded_app(app, &observation.app))
                && let Some(last) = recording.drafts.last_mut().filter(|step| {
                    text(step, "app")
                        == observation
                            .app
                            .bundle_id
                            .as_deref()
                            .unwrap_or(&observation.app.name)
                })
            {
                let before = std::mem::take(&mut recording.last_before);
                let before_app = recording.last_before_app.take();
                if !observation.truncated
                    && !observation.truncated_by_time
                    && observation.app_unresponsive.is_none()
                    && observation.intervention.available
                    && !observation.intervention.requires_requery
                    && same_observation_scope(
                        before_app.as_ref(),
                        &observation.app,
                        &before,
                        &observation.elements,
                    )
                {
                    let expectation = conditions(&before, &observation.elements, last);
                    if !expectation.is_null() {
                        last["expect"] = expectation;
                    }
                }
            }
        } else if crate::is_native_mutation(request)
            && !matches!(
                request,
                EngineRequest::SavedWorkflow(_) | EngineRequest::NativeBatch(_)
            )
            && recording.notes.len() < 50
        {
            recording.last_before.clear();
            recording.last_before_app = None;
            recording.note(format!(
                "{} was not recorded",
                crate::engine_operation(request)
            ));
        }
        if matches!(request, EngineRequest::BrowserActivity { .. })
            && !recording
                .notes
                .iter()
                .any(|note| note == "Browser actions were not recorded")
        {
            recording.note("Browser actions were not recorded".into());
        }
    }
}

fn observed(response: &EngineResponse) -> Option<&Observation> {
    match response {
        EngineResponse::Observe(value) => Some(value),
        EngineResponse::Perception(value) => Some(&value.observation),
        EngineResponse::CompatibilityWait(value) => value.observation.as_ref(),
        _ => None,
    }
}
mod prepare;
