use super::{app_target, js_native::NativeJsBridge};
use mcu_engine::{
    BlockerOptions, EngineRequest, EngineResponse, MenuInvokeOptions, MenuListOptions,
    SystemActionOptions, SystemReadOptions,
};
use mcu_js::{JsCallContext, JsError};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppRead {
    app: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MenuRead {
    app: String,
    menu: Option<String>,
    depth: Option<usize>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MenuAction {
    app: String,
    path: Vec<String>,
}

fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, JsError> {
    serde_json::from_value(value)
        .map_err(|_| JsError::new("invalid_input", "invalid native compatibility arguments"))
}
fn json<T: serde::Serialize>(value: T) -> Result<Value, JsError> {
    serde_json::to_value(value).map_err(|_| {
        JsError::new(
            "runtime_failure",
            "cannot encode native result; do not replay",
        )
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ActivityRead {
    limit: Option<usize>,
}

impl NativeJsBridge {
    pub(super) fn compatibility(
        &self,
        method: &str,
        mut args: Value,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        let mut shared = serde_json::json!({});
        if let Some(args) = args.as_object_mut() {
            for key in [
                "expect",
                "settleMs",
                "effect",
                "includeScreenshot",
                "leaseIdleMs",
                "leaseTimeoutMs",
                "waitForInputMs",
                "summary",
                "foregroundAuto",
            ] {
                if let Some(value) = args.remove(key) {
                    shared[key] = value;
                }
            }
        }
        match method {
            "native.activity" => {
                let args: ActivityRead = parse(args)?;
                let limit = args.limit.unwrap_or(100);
                if !(1..=500).contains(&limit) {
                    return Err(JsError::new(
                        "invalid_input",
                        "activity limit must be 1 through 500",
                    ));
                }
                let response = self.request_controlled(
                    EngineRequest::Activity { limit },
                    control,
                    Duration::ZERO,
                    None,
                )?;
                match response {
                    EngineResponse::Activity(rows) => json(rows),
                    _ => Err(JsError::new("runtime_failure", "unexpected activity reply")),
                }
            }
            "native.wait" => {
                let request: mcu_engine::WaitOptions = parse(args)?;
                let response = self.request_controlled(
                    EngineRequest::Wait(request),
                    control,
                    Duration::ZERO,
                    None,
                )?;
                match response {
                    EngineResponse::Wait(value) => json(value),
                    _ => Err(JsError::new("runtime_failure", "unexpected wait reply")),
                }
            }
            "native.menu.list" => {
                let args: MenuRead = parse(args)?;
                let depth = args.depth.unwrap_or(4);
                if !(1..=8).contains(&depth) {
                    return Err(JsError::new(
                        "invalid_input",
                        "menu depth must be 1 through 8",
                    ));
                }
                let response = self.request_controlled(
                    EngineRequest::MenuList(MenuListOptions {
                        target: app_target(args.app),
                        menu: args.menu,
                        depth,
                        limit: 500,
                    }),
                    control,
                    Duration::ZERO,
                    None,
                )?;
                match response {
                    EngineResponse::MenuList(value) => json(value),
                    _ => Err(JsError::new("runtime_failure", "unexpected menu reply")),
                }
            }
            "native.menu.invoke" => {
                let args: MenuAction = parse(args)?;
                if args.path.is_empty()
                    || args.path.len() > 8
                    || args
                        .path
                        .iter()
                        .any(|part| part.is_empty() || part.len() > 500)
                {
                    return Err(JsError::new(
                        "invalid_input",
                        "an exact menu path is required",
                    ));
                }
                let response = self.request_controlled(
                    serde_json::from_value(serde_json::json!({"method":"action_contract","options":shared,"request":EngineRequest::MenuInvoke(MenuInvokeOptions {
                        target: app_target(args.app),
                        path: args.path,
                    })})).map_err(|error|JsError::new("invalid_input",error.to_string()))?,
                    control,
                    Duration::ZERO,
                    Some("menu_invoke"),
                )?;
                match response {
                    EngineResponse::ActionContract(value) => json(value),
                    EngineResponse::MenuInvoke(value) => json(value),
                    _ => Err(JsError::new(
                        "runtime_failure",
                        "unexpected menu action reply; do not replay",
                    )),
                }
            }
            "native.blockers" => {
                let args: AppRead = parse(args)?;
                let response = self.request_controlled(
                    EngineRequest::Blockers(BlockerOptions::bounded(
                        Some(app_target(args.app)),
                        500,
                        16,
                    )),
                    control,
                    Duration::ZERO,
                    None,
                )?;
                match response {
                    // The same classified report as macos_blockers, never the raw observation.
                    EngineResponse::Blockers(value) => Ok(crate::blocker_report_data(value)),
                    _ => Err(JsError::new("runtime_failure", "unexpected blockers reply")),
                }
            }
            "native.system.read" => {
                let request: SystemReadOptions = parse(args)?;
                let response = self.request_controlled(
                    EngineRequest::SystemRead(request),
                    control,
                    Duration::ZERO,
                    None,
                )?;
                match response {
                    EngineResponse::SystemRead(value) => {
                        if let Some(id) = &value.observation_id {
                            self.remember_observation(id, control);
                        }
                        json(value)
                    }
                    _ => Err(JsError::new("runtime_failure", "unexpected system reply")),
                }
            }
            "native.system.action" => {
                let request: SystemActionOptions = parse(args)?;
                self.take_observation(&request.observation_id, control)?;
                let response = self.request_controlled(
                    serde_json::from_value(serde_json::json!({"method":"action_contract","options":shared,"request":EngineRequest::SystemAction(request)})).map_err(|error|JsError::new("invalid_input",error.to_string()))?,
                    control,
                    Duration::ZERO,
                    Some("system_action"),
                )?;
                match response {
                    EngineResponse::ActionContract(value) => json(value),
                    EngineResponse::SystemAction(value) => json(value),
                    _ => Err(JsError::new(
                        "runtime_failure",
                        "unexpected system action reply; do not replay",
                    )),
                }
            }
            _ => Err(JsError::new(
                "unsupported_api",
                "native API is not implemented",
            )),
        }
    }
}
