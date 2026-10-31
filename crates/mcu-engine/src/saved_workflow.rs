//! Data-only retained workflows. Files are parsed as JSON, never evaluated as JavaScript.
use crate::{EngineError, LocalEngine, RequestControl};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Mutex};

mod actions;
mod compatibility;
mod compiler;
mod demonstrate;
mod demonstration_control;
mod digest;
mod lifecycle;
mod recorder;
pub(crate) mod replay;
pub(crate) mod resolve;
mod storage;

pub const FORMAT: &str = "macos-computer-use/workflow@1";
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWorkflowRequest {
    pub action: String,
    #[serde(flatten)]
    pub args: serde_json::Map<String, Value>,
}
#[derive(Default)]
pub(crate) struct WorkflowRegistry {
    recordings: Mutex<HashMap<String, recorder::Recording>>,
    demonstrations: Mutex<HashMap<String, demonstration_control::DemoRun>>,
}
pub(crate) fn fail(code: &str, message: &str) -> EngineError {
    EngineError::Remote {
        code: code.into(),
        message: message.into(),
        outcome: mcu_protocol::Outcome::Refused,
    }
}
pub(crate) fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}
pub(crate) fn flag(value: &Value, key: &str, fallback: bool) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(fallback)
}
pub(crate) fn number(value: &Value, key: &str, fallback: u64) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(fallback)
}
impl LocalEngine {
    pub fn has_live_workflow_ownership_for_session(&self, session: &str) -> bool {
        self.workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(session)
            || self.teach.has_ownership_for_session(session)
            || self.demo_has_ownership_for_session(session)
    }
    pub fn has_live_workflow_ownership(&self) -> bool {
        !self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_empty()
            || self.teach.has_ownership()
            || self.demo_has_ownership()
    }
    pub(crate) fn saved_workflow(
        &self,
        request: SavedWorkflowRequest,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        let args = Value::Object(request.args);
        let name = text(&args, "name");
        match request.action.as_str() {
            "describe" => self.workflow_describe(&args, control),
            "resolve" => self.workflow_resolve(&args, control),
            "record" => self.workflow_record(name, &args, control),
            "stop" => self.workflow_stop(&args, control),
            "cancel" => {
                let removed = self
                    .workflows
                    .recordings
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(control.session_id());
                self.session_cleanup_changed(control.session_id());
                Ok(json!({"cancelled":removed.is_some()}))
            }
            "status" => Ok(self.workflow_status(control)),
            "list" => storage::list(),
            "get" | "load" => {
                if flag(&args, "forRun", false) {
                    self.workflow_require_idle(control)?;
                }
                storage::load(name)
            }
            "delete" | "remove" => storage::remove(name),
            "save" => storage::save(
                args.get("workflow")
                    .ok_or_else(|| fail("workflow_invalid", "workflow is required"))?,
                flag(&args, "overwrite", false),
            ),
            "save_cache" => storage::save_cache(name, &args),
            "run" => {
                self.workflow_require_idle(control)?;
                let loaded = storage::load(name)?;
                let workflow = &loaded["workflow"];
                let steps = bind(workflow, args.get("params").unwrap_or(&json!({})))?;
                let options = args.get("options").unwrap_or(&args);
                let mut report = self.replay_workflow(&steps, name, options, control)?;
                if flag(options, "saveCache", true)
                    && report["cacheUpdates"]
                        .as_array()
                        .is_some_and(|v| !v.is_empty())
                {
                    report["cacheSaved"] = storage::save_cache(
                        name,
                        &json!({"hash":loaded["hash"],"updates":report["cacheUpdates"]}),
                    )?;
                }
                Ok(report)
            }
            "demonstrate" => self.demonstrate_workflow(name, &args, control),
            _ => Err(fail("invalid_input", "Unknown workflow action")),
        }
    }
    fn workflow_require_idle(&self, control: &RequestControl) -> Result<(), EngineError> {
        if self
            .workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .contains_key(control.session_id())
        {
            return Err(fail(
                "workflow_recording_active",
                "Stop the session recording before replay or demonstration",
            ));
        }
        Ok(())
    }
    pub(crate) fn workflow_disconnect(&self, session: &str) {
        self.demo_disconnect(session);
        self.workflows
            .recordings
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(session);
        self.teach.close_session(session, "cancelled");
        self.refresh_presentation();
        self.session_cleanup_changed(session);
    }
}
pub(crate) fn bind(workflow: &Value, supplied: &Value) -> Result<Vec<Value>, EngineError> {
    let params = workflow["params"]
        .as_object()
        .ok_or_else(|| fail("workflow_invalid", "params must be an object"))?;
    let supplied = supplied
        .as_object()
        .ok_or_else(|| fail("parameter_invalid", "params must be an object of strings"))?;
    for (key, value) in supplied {
        if !params.contains_key(key) {
            return Err(fail("parameter_unknown", "Unknown workflow parameter"));
        }
        if !value.is_string() {
            return Err(fail(
                "parameter_invalid",
                "Parameter values must be strings",
            ));
        }
    }
    let mut values = HashMap::new();
    for (key, param) in params {
        if flag(param, "secret", false) {
            continue;
        }
        let value = supplied
            .get(key)
            .or_else(|| param.get("default"))
            .and_then(Value::as_str)
            .ok_or_else(|| {
                fail(
                    "parameter_missing",
                    &format!("Required workflow parameter {key} is missing"),
                )
            })?;
        values.insert(key.clone(), value.to_string());
    }
    let mut steps = workflow["steps"]
        .as_array()
        .cloned()
        .ok_or_else(|| fail("workflow_invalid", "steps must be an array"))?;
    for step in &mut steps {
        template(step, &values)?;
    }
    Ok(steps)
}
fn template(value: &mut Value, values: &HashMap<String, String>) -> Result<(), EngineError> {
    match value {
        Value::String(s) => {
            let mut result = String::new();
            let mut rest = s.as_str();
            while let Some(start) = rest.find("{{") {
                result.push_str(&rest[..start]);
                rest = &rest[start + 2..];
                let end = rest
                    .find("}}")
                    .ok_or_else(|| fail("workflow_invalid", "Unclosed parameter template"))?;
                let name = &rest[..end];
                result.push_str(
                    values.get(name).ok_or_else(|| {
                        fail("parameter_missing", "Template parameter is missing")
                    })?,
                );
                rest = &rest[end + 2..];
            }
            result.push_str(rest);
            *s = result;
        }
        Value::Array(items) => {
            for item in items {
                template(item, values)?;
            }
        }
        Value::Object(items) => {
            for (_, item) in items
                .iter_mut()
                .filter(|(key, _)| !matches!(key.as_str(), "summary" | "label"))
            {
                template(item, values)?;
            }
        }
        _ => {}
    }
    Ok(())
}
