use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};

use mcu_engine::{ActivationPolicy, CaptureOptions, EngineRequest, EngineResponse, ObserveOptions};
use mcu_js::{JsBridge, JsCallContext, JsError, JsImage};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{app_target, engine_call::EngineCaller};

/// Native reads share the MCP engine boundary; this bridge never starts a legacy server.
pub(super) struct NativeJsBridge {
    pub caller: EngineCaller,
    pub runtime: tokio::runtime::Handle,
    pub observations: Mutex<VecDeque<(String, u64)>>,
    pub browser: mcu_browser::BrowserSession,
    pub images: Mutex<Vec<super::js_native_extra::StoredImage>>,
    pub production_compatibility: bool,
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AppOptions {
    #[serde(default)]
    include_background: bool,
    emit: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ObservationOptions {
    app: String,
    limit: Option<usize>,
    max_depth: Option<usize>,
    #[serde(default, rename = "includeBlockers")]
    include_blockers: bool,
    #[serde(default, rename = "includeMenuBar")]
    include_menu_bar: bool,
    #[serde(default, rename = "windowId")]
    window_id: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CaptureArgs {
    app: String,
    window_id: Option<u32>,
}

fn options(args: Value) -> Result<AppOptions, JsError> {
    let Value::Array(mut values) = args else {
        return Err(invalid("expected an argument array"));
    };
    if values.len() > 1 {
        return Err(invalid("expected at most one options object"));
    }
    values.pop().map_or_else(
        || Ok(AppOptions::default()),
        |value| serde_json::from_value(value).map_err(|_| invalid("invalid app options")),
    )
}

fn invalid(message: &str) -> JsError {
    JsError::new("invalid_input", message)
}

impl NativeJsBridge {
    pub(super) fn remember_observation(&self, id: &str, control: &JsCallContext) {
        let mut issued = self.observations.lock().expect("JS observations");
        issued.retain(|(_, generation)| *generation == control.generation);
        if issued.len() >= 64 {
            issued.pop_front();
        }
        issued.push_back((id.to_owned(), control.generation));
    }

    pub(super) fn take_observation(
        &self,
        id: &str,
        control: &JsCallContext,
    ) -> Result<(), JsError> {
        control.check()?;
        let mut issued = self.observations.lock().expect("JS observations");
        let index = issued.iter().position(|(owned, generation)| owned == id && *generation == control.generation)
            .ok_or_else(|| JsError::new("stale_observation", "observe in this JavaScript session before acting; the ref is expired, foreign or already used"))?;
        issued.remove(index);
        Ok(())
    }

    fn request(
        &self,
        request: EngineRequest,
        control: &JsCallContext,
    ) -> Result<EngineResponse, JsError> {
        self.request_controlled(request, control, Duration::ZERO, None)
    }

    pub(super) fn request_controlled(
        &self,
        request: EngineRequest,
        control: &JsCallContext,
        input_wait: Duration,
        operation: Option<&'static str>,
    ) -> Result<EngineResponse, JsError> {
        control.check()?;
        let effect = operation
            .map(|operation| control.begin_effect(operation))
            .transpose()?;
        let result = self.runtime.block_on(async {
            let cancellation = CancellationToken::new();
            let pending = self.caller.call(
                request,
                control.trace.child(),
                cancellation.clone(),
                Some(control.deadline),
                input_wait,
            );
            tokio::pin!(pending);
            tokio::select! {
                result = &mut pending => result,
                _ = async {
                    tokio::select! {
                        _ = control.cancellation.cancelled() => {},
                        _ = control.lifetime.cancelled() => {},
                        _ = control.reset_cancellation.cancelled() => {},
                        _ = tokio::time::sleep_until(control.deadline.into()) => {},
                    }
                } => {
                    cancellation.cancel();
                    // Settle the engine call through the same bounded cleanup as direct MCP.
                    // Never let a later cell inherit an earlier cell's pending native read.
                    pending.await
                }
            }
        });
        let delivery = match &result {
            Ok(EngineResponse::ActionContract(result)) => match result["dispatched"].as_bool() {
                Some(true) => "delivered_unverified",
                Some(false) => "not_delivered",
                None => "unknown",
            },
            Ok(
                EngineResponse::Drag(result)
                | EngineResponse::Press(result)
                | EngineResponse::MovePointer(result)
                | EngineResponse::Scroll(result)
                | EngineResponse::MenuInvoke(result)
                | EngineResponse::Click(result)
                | EngineResponse::SetValue(result)
                | EngineResponse::SelectText(result)
                | EngineResponse::InsertText(result)
                | EngineResponse::AxAction(result)
                | EngineResponse::PressKey(result)
                | EngineResponse::TypeText(result),
            ) => {
                if result.dispatched {
                    "delivered_unverified"
                } else {
                    "not_delivered"
                }
            }
            Ok(_) => {
                if operation.is_some() {
                    "unknown"
                } else {
                    "not_delivered"
                }
            }
            Err(error)
                if matches!(
                    error.outcome(),
                    mcu_protocol::Outcome::Refused
                        | mcu_protocol::Outcome::Cancelled
                        | mcu_protocol::Outcome::Timeout
                ) =>
            {
                "not_delivered"
            }
            Err(_) => "unknown",
        };
        if let Some(effect) = effect {
            control.finish_effect(effect, delivery);
        }
        control.check()?;
        result.map_err(|error| {
            let public_code=if self.production_compatibility{super::production_errors::code(error.code())}else{error.code()};
            let mut details=error.details().cloned().unwrap_or_else(||json!({}));
            if let Some(object)=details.as_object_mut(){object.extend(json!({"nativeCode":error.code(),"outcome":error.outcome(),"delivery":if operation.is_some(){delivery}else{"not_delivered"},"requiresObservation":operation.is_some()}).as_object().unwrap().clone());}
            JsError::new(
                "native_error",
                format!(
                    "{}: {}; observe before continuing; do not replay automatically",
                    public_code,super::production_errors::message(error.code(),&error.to_string())
                ),
            )
            .with_details(details)
        })
    }

    fn state(&self, args: Value, control: &JsCallContext, full: bool) -> Result<Value, JsError> {
        let options = options(args)?;
        let _emit = options.emit;
        let (applications, capabilities) = if full {
            let EngineResponse::Snapshot(snapshot) =
                self.request(EngineRequest::Snapshot, control)?
            else {
                return Err(JsError::new(
                    "runtime_failure",
                    "mismatched native state reply",
                ));
            };
            let EngineResponse::WorkerPermissions(permission_report) = self.request(
                EngineRequest::WorkerPermissions {
                    recheck_screen_capture: false,
                },
                control,
            )?
            else {
                return Err(JsError::new(
                    "runtime_failure",
                    "mismatched native capability report",
                ));
            };
            let native_capabilities = &permission_report["capabilities"];
            (
                snapshot.applications,
                json!({
                    "os":native_capabilities["os"]["version"],
                    "arch":native_capabilities["arch"],
                    "translated":native_capabilities["translated"],
                    "available":native_capabilities["available"],
                    "unavailable":native_capabilities["unavailable"],
                    "platform": snapshot.platform,
                    "permissions": snapshot.permissions,
                    "nativeReads": true,
                    "nativeActions": true,
                    "browser": true,
                    "browserScope": if self.production_compatibility{"owned-tab-and-descendant-frames"}else{"ref-based-main-frame"},
                    "playwright": false,
                    "playwrightCompatibility":"documented-subset",
                    "images": true,
                    "imageFormats": ["image/png", "image/jpeg"],
                    "automaticLaunch": true,
                    "coordinateInput": true,
                    "supportedNativeActions": ["press", "click", "hover", "scroll", "drag", "set_value", "select_text", "insert_text", "ax_action", "secondary_action", "press_key", "type_text", "paste", "scroll_to", "context_menu", "menu", "windows", "record"],
                }),
            )
        } else {
            let EngineResponse::Applications(applications) =
                self.request(EngineRequest::Applications, control)?
            else {
                return Err(JsError::new(
                    "runtime_failure",
                    "mismatched native apps reply",
                ));
            };
            (applications, Value::Null)
        };
        let apps: Vec<Value> = applications
            .running
            .into_iter()
            .filter(|app| {
                options.include_background || app.activation_policy == ActivationPolicy::Regular
            })
            .map(|app| {
                json!({
                    "id": app.bundle_id.unwrap_or_else(|| app.pid.to_string()),
                    "displayName": app.name,
                    "isRunning": true,
                })
            })
            .collect();
        if full {
            Ok(json!({
                "apps": apps,
                "browsers": self.browser_call("browser.list", json!({}), control)?,
                "capabilities": capabilities,
                "errors": [],
            }))
        } else {
            Ok(json!(apps))
        }
    }
}

impl JsBridge for NativeJsBridge {
    fn stage_upload(
        &self,
        args: Value,
        bytes: Vec<u8>,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        self.stage_browser_upload(args, bytes, control)
    }
    fn reset(&self, generation: u64) {
        self.observations.lock().expect("JS observations").clear();
        self.images.lock().expect("JS images").clear();
        self.browser.reset(generation);
    }
    fn capture(&self, args: Value, control: &JsCallContext) -> Result<JsImage, JsError> {
        control.check()?;
        control.mark_app_content();
        if args.get("nativeImageHandle").is_some() {
            return self.result_image(&args, control);
        }
        if args.get("nativePerceive").is_some() || args.get("nativeZoom").is_some() {
            return self.perception_capture(args, control);
        }
        if args.get("browserHandle").is_some() {
            return self.browser_capture(args, control);
        }
        let args: CaptureArgs = serde_json::from_value(args)
            .map_err(|_| invalid("capture expects {app, windowId?}"))?;
        if args.app.trim().is_empty() || args.app.len() > 4096 {
            return Err(invalid("invalid capture app"));
        }
        let response = self.request(
            EngineRequest::Capture(CaptureOptions {
                target: app_target(args.app),
                window_id: args.window_id,
            }),
            control,
        )?;
        let EngineResponse::Capture(capture) = response else {
            return Err(JsError::new(
                "runtime_failure",
                "mismatched native capture reply",
            ));
        };
        let (width, height) = mcu_js::png_dimensions(&capture.png)?;
        if width != capture.pixel_width || height != capture.pixel_height {
            return Err(JsError::new(
                "invalid_image",
                "capture geometry does not match its PNG",
            ));
        }
        control.check()?;
        Ok(JsImage {
            bytes: capture.png,
            mime_type: "image/png",
            metadata: json!({
                "windowId": capture.window_id, "pixelWidth": width, "pixelHeight": height,
                "frame": capture.frame, "redactions": capture.redactions,
                "captureEngine": capture.capture_engine, "coordinateInput": false,
            }),
        })
    }

    fn call(&self, method: &str, args: Value, control: &JsCallContext) -> Result<Value, JsError> {
        control.check()?;
        if method == "native.configuration" {
            return Ok(json!({"productionCompatibility":self.production_compatibility}));
        }
        if method == "cua.rewriteDocumentation" {
            return Ok(json!(super::native_documentation::DOCUMENTATION));
        }
        if !["native.clipboard", "native.keep_awake"].contains(&method) {
            control.mark_app_content();
        }
        if [
            "native.pixel",
            "native.compatibility_action",
            "native.precise_scroll",
            "native.secondary_action",
            "native.context_menu",
            "native.clipboard",
            "native.public_wait",
            "native.public_batch",
            "native.saved_workflow",
            "native.teach",
            "native.structured",
            "native.desktop.read",
            "native.desktop.action",
            "native.agent_desk",
            "native.perceive",
            "native.keep_awake",
            "native.start_app",
            "native.quit_app",
            "native.record",
            "native.placement_status",
        ]
        .contains(&method)
        {
            return self.extra_call(method, args, control);
        }
        if method.starts_with("browser.") {
            return self.browser_call(method, args, control);
        }
        if method == "native.activity"
            || method == "native.wait"
            || method.starts_with("native.menu.")
            || method.starts_with("native.system.")
            || method == "native.blockers"
        {
            return self
                .compatibility(method, args, control)
                .and_then(|mut data| {
                    if method.starts_with("native.system.") {
                        super::production_windows::adapt(&mut data);
                    }
                    if method == "native.system.action" {
                        super::production_windows::result(&mut data);
                    }
                    self.retain_result_images(data, control)
                });
        }
        match method {
            "native.action" => self.action(args, control),
            "cua.listApps" => self.state(args, control, false),
            "cua.getState" => self.state(args, control, true),
            "native.observe" => {
                let options: ObservationOptions = serde_json::from_value(args).map_err(|_| {
                    invalid("native.observe expects {app, limit?, max_depth?, includeBlockers?}")
                })?;
                let limit = options.limit.unwrap_or(200);
                let depth = options.max_depth.unwrap_or(12);
                if options.app.trim().is_empty()
                    || options.app.len() > 4096
                    || !(1..=2000).contains(&limit)
                    || !(1..=32).contains(&depth)
                {
                    return Err(invalid("invalid app, node limit or observation depth"));
                }
                let mut request = ObserveOptions::bounded(app_target(options.app), limit, depth)
                    .with_blockers(options.include_blockers);
                request.include_menu_bar = options.include_menu_bar;
                request.window_id = options.window_id;
                let request = if self.production_compatibility {
                    request
                } else {
                    request.passive_only()
                };
                let EngineResponse::Observe(observation) =
                    self.request(EngineRequest::Observe(request), control)?
                else {
                    return Err(JsError::new(
                        "runtime_failure",
                        "mismatched observation reply",
                    ));
                };
                if Instant::now() >= control.deadline {
                    return Err(JsError::new(
                        "timeout",
                        "native read exceeded the cell deadline",
                    ));
                }
                self.remember_observation(&observation.observation_id, control);
                serde_json::to_value(observation).map_err(|_| {
                    JsError::new("runtime_failure", "cannot encode native observation")
                })
            }
            _ => Err(JsError::new(
                "unsupported_api",
                "binding is not implemented in this Rust migration checkpoint",
            )),
        }
    }
}
