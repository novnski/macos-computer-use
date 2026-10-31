//! Additive public bindings use the same controlled engine service as direct tools.
use super::js_native::NativeJsBridge;
use mcu_engine::{EngineRequest, EngineResponse};
use mcu_js::{JsCallContext, JsError, JsImage};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) struct StoredImage {
    pub app: String,
    pub generation: u64,
    pub image: JsImage,
}

impl NativeJsBridge {
    pub(super) fn retain_result_images(
        &self,
        mut data: Value,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        let extracted = super::production_images::extract_js(&mut data)?;
        let mut images = self.images.lock().expect("JS images");
        images.retain(|image| image.generation == control.generation);
        let mut handles = Vec::new();
        for image in extracted {
            let token = uuid::Uuid::new_v4().to_string();
            if images.len() >= 4 {
                images.remove(0);
            }
            images.push(StoredImage {
                app: token.clone(),
                generation: control.generation,
                image,
            });
            handles.push(token);
        }
        super::production_images::handles(&mut data, &handles);
        Ok(data)
    }

    pub(super) fn result_image(
        &self,
        args: &Value,
        control: &JsCallContext,
    ) -> Result<JsImage, JsError> {
        let token = args["nativeImageHandle"]
            .as_str()
            .ok_or_else(|| JsError::new("invalid_input", "native image handle is required"))?;
        self.images
            .lock()
            .expect("JS images")
            .iter()
            .find(|image| image.app == token && image.generation == control.generation)
            .map(|image| image.image.clone())
            .ok_or_else(|| {
                JsError::new(
                    "stale_image",
                    "native image is expired or belongs to another generation",
                )
            })
    }
    fn extra_request(
        &self,
        method: &str,
        args: Value,
        control: &JsCallContext,
        operation: Option<&'static str>,
    ) -> Result<EngineResponse, JsError> {
        let Value::Object(mut args) = args else {
            return Err(JsError::new(
                "invalid_input",
                "binding arguments must be an object",
            ));
        };
        args.insert("method".into(), json!(method));
        if [
            "compatibility_action",
            "scroll_to",
            "secondary_action",
            "context_menu",
        ]
        .contains(&method)
        {
            let mut options = json!({});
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
                    options[key] = value;
                }
            }
            args = serde_json::from_value(
                json!({"method":"action_contract","request":args,"options":options}),
            )
            .expect("action wrapper object");
        }
        let request: EngineRequest =
            serde_json::from_value(Value::Object(args)).map_err(|error| {
                JsError::new(
                    "invalid_input",
                    format!("invalid {method} arguments: {error}"),
                )
            })?;
        self.request_controlled(request, control, Duration::ZERO, operation)
    }

    pub(super) fn extra_call(
        &self,
        method: &str,
        args: Value,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        if method == "native.record" {
            let (engine_method, request, multiple) = super::production_recording::request(&args)
                .map_err(|error| JsError::new("invalid_input", error.message))?;
            let response = self.extra_request(
                engine_method,
                request,
                control,
                if args["action"] == "status" {
                    None
                } else {
                    Some("record")
                },
            )?;
            let mut response = serde_json::to_value(response)
                .map_err(|_| JsError::new("runtime_failure", "cannot encode recording result"))?;
            let data = response
                .get_mut("data")
                .map(Value::take)
                .unwrap_or_else(|| json!({}));
            return Ok(super::production_recording::result(data, multiple));
        }
        if method == "native.pixel" {
            let app = args["app"]
                .as_str()
                .ok_or_else(|| JsError::new("invalid_input", "pixel requires app"))?;
            let x = args["x"]
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())
                .ok_or_else(|| {
                    JsError::new("invalid_input", "pixel x must be a nonnegative integer")
                })?;
            let y = args["y"]
                .as_u64()
                .and_then(|value| u32::try_from(value).ok())
                .ok_or_else(|| {
                    JsError::new("invalid_input", "pixel y must be a nonnegative integer")
                })?;
            let images = self.images.lock().expect("JS images");
            let image = images
                .iter()
                .find(|image| image.app == app && image.generation == control.generation)
                .ok_or_else(|| {
                    JsError::new(
                        "screenshot_required",
                        "capture this app before reading a pixel",
                    )
                })?;
            if image.image.mime_type != "image/png" {
                return Err(JsError::new(
                    "png_required",
                    "capture PNG before reading a pixel",
                ));
            }
            let pixel = mcu_js::png_pixel(&image.image.bytes, x, y)?;
            return Ok(json!({"r":pixel[0],"g":pixel[1],"b":pixel[2],"a":pixel[3]}));
        }
        let (mut engine_method, operation, authority) = match method {
            "native.compatibility_action" => (
                "compatibility_action",
                Some(match args["operation"]["kind"].as_str() {
                    Some("click") => "click",
                    Some("drag") => "drag",
                    Some("hover") => "hover",
                    Some("scroll") => "scroll",
                    Some("key") => "press_key",
                    Some("type_text") => "type_text",
                    Some("paste") => "paste",
                    _ => "native_input",
                }),
                true,
            ),
            "native.precise_scroll" => ("scroll_to", Some("scroll_to"), true),
            "native.secondary_action" => ("secondary_action", Some("secondary_action"), true),
            "native.context_menu" => ("context_menu", Some("context_menu"), true),
            "native.clipboard" => (
                "clipboard",
                if args["operation"]["kind"]
                    .as_str()
                    .is_some_and(|kind| kind.starts_with("write"))
                {
                    Some("clipboard_write")
                } else {
                    None
                },
                false,
            ),
            "native.public_wait" => ("compatibility_wait", None, false),
            "native.keep_awake" => ("keep_awake", Some("keep_awake"), false),
            "native.start_app" => ("start_app", Some("start_app"), false),
            "native.quit_app" => ("quit_app", Some("quit_app"), false),
            "native.placement_status" => ("placement_status", None, false),
            "native.public_batch" => ("native_batch", Some("batch"), true),
            "native.saved_workflow" => ("saved_workflow", Some("workflow"), false),
            "native.teach" => ("teach", Some("teach"), false),
            "native.structured" => (
                "structured",
                if ["shortcut_run", "script_run"].contains(&args["action"].as_str().unwrap_or("")) {
                    Some("structured")
                } else {
                    None
                },
                false,
            ),
            "native.desktop.read" => ("desktop_read", None, false),
            "native.desktop.action" => ("desktop_action", Some("desktop_action"), false),
            "native.agent_desk" => (
                "agent_desk",
                if args["action"] == "status" {
                    None
                } else {
                    Some("agent_desk")
                },
                false,
            ),
            "native.perceive" => ("perceive", None, false),
            _ => {
                return Err(JsError::new(
                    "unsupported_api",
                    "native binding is unavailable",
                ));
            }
        };
        if authority {
            let id = args["observationId"]
                .as_str()
                .ok_or_else(|| JsError::new("invalid_input", "observationId is required"))?;
            self.take_observation(id, control)?;
        }
        let mut args = args;
        if method == "native.quit_app" {
            super::production::protect_quit_args(&mut args)
                .map_err(|error| JsError::new("invalid_input", error.message))?;
        }
        if method == "native.context_menu" {
            let selected = args
                .as_object_mut()
                .unwrap()
                .remove("target")
                .ok_or_else(|| JsError::new("invalid_input", "context menu target is required"))?;
            if selected["kind"] == "element" {
                args["elementId"] = selected["elementId"].clone();
                args["delivery"] = json!("background");
            } else {
                let menu_method = args
                    .as_object_mut()
                    .unwrap()
                    .remove("menuMethod")
                    .unwrap_or_else(|| json!("auto"));
                let path = args.as_object_mut().unwrap().remove("path");
                args["target"] = selected;
                args["operation"] = json!({"kind":"context_menu","menuMethod":menu_method,"path":path,"delivery":"background"});
                engine_method = "compatibility_action";
            }
        }
        if method == "native.public_wait" {
            if let Some(app) = args.as_object_mut().and_then(|args| args.remove("app")) {
                args["target"] =
                    serde_json::to_value(super::app_target(app.as_str().unwrap_or("").to_owned()))
                        .unwrap();
            }
            args.as_object_mut().map(|args| args.remove("format"));
        }
        let response = self.extra_request(engine_method, args, control, operation)?;
        let mut response = serde_json::to_value(response).map_err(|_| {
            JsError::new(
                "runtime_failure",
                "cannot encode native result; do not replay",
            )
        })?;
        let data = response
            .get_mut("data")
            .map(Value::take)
            .unwrap_or_else(|| json!({}));
        if method == "native.public_wait" && data["matched"] == false {
            return Err(JsError::new(
                "wait_timeout",
                "No requested condition held within the wait deadline; nothing was changed",
            )
            .with_details(data));
        }
        if method == "native.quit_app"
            && ["quit_blocked", "quit_timeout"].contains(&data["status"].as_str().unwrap_or(""))
        {
            let code = if data["status"] == "quit_blocked" {
                "quit_blocked"
            } else {
                "quit_timeout"
            };
            return Err(JsError::new(
                code,
                "App did not quit; inspect the result and never replay automatically",
            )
            .with_details(data));
        }
        if let Some(id) = data["observation"]["observationId"]
            .as_str()
            .or_else(|| data["observationId"].as_str())
        {
            self.remember_observation(id, control);
        }
        // Bytes travel only through the binary capture channel, never a huge JSON number array.
        self.retain_result_images(data, control)
    }

    pub(super) fn perception_capture(
        &self,
        args: Value,
        control: &JsCallContext,
    ) -> Result<JsImage, JsError> {
        let (method, request) = if let Some(args) = args.get("nativePerceive") {
            ("perceive", args.clone())
        } else {
            ("zoom", args["nativeZoom"].clone())
        };
        let app = request["observe"]["target"].to_string();
        let response = self.extra_request(method, request, control, None)?;
        let (image, mut metadata) = match response {
            EngineResponse::Perception(result) => {
                self.remember_observation(&result.observation.observation_id, control);
                let metadata =
                    json!({"observation":result.observation,"ocr":result.ocr,"marks":result.marks});
                (
                    result.screenshot.ok_or_else(|| {
                        JsError::new("capture_unavailable", "paired capture returned no image")
                    })?,
                    metadata,
                )
            }
            EngineResponse::Image(image) => (image, json!({})),
            _ => {
                return Err(JsError::new(
                    "runtime_failure",
                    "mismatched native image reply",
                ));
            }
        };
        let mut image_metadata = serde_json::to_value(&image)
            .map_err(|_| JsError::new("runtime_failure", "cannot encode image metadata"))?;
        image_metadata.as_object_mut().unwrap().remove("data");
        metadata
            .as_object_mut()
            .unwrap()
            .extend(image_metadata.as_object().unwrap().clone());
        let mime_type = match image.mime_type.as_str() {
            "image/png" => "image/png",
            "image/jpeg" => "image/jpeg",
            _ => {
                return Err(JsError::new(
                    "invalid_image",
                    "unsupported native image MIME type",
                ));
            }
        };
        let image = JsImage {
            bytes: image.data,
            mime_type,
            metadata,
        };
        // Retain at most four bounded images. App identity and generation both scope pixels.
        let mut images = self.images.lock().expect("JS images");
        images.retain(|image| image.generation == control.generation && image.app != app);
        if images.len() >= 4 {
            images.remove(0);
        }
        images.push(StoredImage {
            app,
            generation: control.generation,
            image: image.clone(),
        });
        Ok(image)
    }
}
