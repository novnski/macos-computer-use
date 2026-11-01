//! Additive public bindings use the same controlled engine service as direct tools.
use super::js_native::{
    NativeJsBridge, has_result_images, image_error_after_dispatch, result_observation_pair,
};
use mcu_engine::{EngineRequest, EngineResponse};
use mcu_js::{JsCallContext, JsError, JsImage};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) struct StoredImage {
    pub app: String,
    pub handle: String,
    pub generation: u64,
    pub image: JsImage,
    // Existing bounded image record carries a pending family until this image is emitted.
    pub authority_pair: Option<(String, Option<String>)>,
}

#[derive(Default)]
pub(super) struct ImageCache {
    pub generation: u64,
    pub entries: Vec<StoredImage>,
}

impl ImageCache {
    fn admit_generation(&mut self, control: &JsCallContext) -> Result<(), JsError> {
        control.check()?;
        if control.generation < self.generation {
            return Err(JsError::new(
                "generation_invalidated",
                "JavaScript runtime was reset",
            ));
        }
        if control.generation > self.generation {
            self.generation = control.generation;
            self.entries.clear();
        }
        Ok(())
    }
}

impl NativeJsBridge {
    pub(super) fn retain_result_images(
        &self,
        mut data: Value,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        let pair = super::js_native::result_observation_pair(&data);
        let extracted = super::production_images::extract_js(&mut data)?;
        if let Some((_, Some(capture))) = &pair
            && !extracted
                .iter()
                .any(|image| image.metadata["captureId"].as_str() == Some(capture.as_str()))
        {
            return Err(JsError::new(
                "invalid_image",
                "paired capture image was not extracted",
            ));
        }
        let last = extracted.len().checked_sub(1);
        let mut cache = self.images.lock().expect("JS images");
        cache.admit_generation(control)?;
        let images = &mut cache.entries;
        let mut handles = Vec::new();
        for (index, image) in extracted.into_iter().enumerate() {
            let token = uuid::Uuid::new_v4().to_string();
            if images.len() >= 4 {
                images.remove(0);
            }
            images.push(StoredImage {
                app: token.clone(),
                handle: token.clone(),
                generation: control.generation,
                image,
                authority_pair: if Some(index) == last {
                    pair.clone()
                } else {
                    None
                },
            });
            handles.push(token);
        }
        super::production_images::handles(&mut data, &handles);
        Ok(data)
    }

    pub(super) fn prepare_result_images(
        &self,
        data: Value,
        control: &JsCallContext,
        attempted: bool,
    ) -> Result<Value, JsError> {
        let pair = result_observation_pair(&data);
        let action = json!({"dispatched":data["dispatched"],"effect":data.get("effect")});
        let mut result = self
            .retain_result_images(data, control)
            .map_err(|error| image_error_after_dispatch(error, &action, attempted))?;
        control
            .check()
            .map_err(|error| image_error_after_dispatch(error, &action, attempted))?;
        if let Some((observation, None)) = pair
            && !has_result_images(&result)
        {
            self.remember_observation(&observation, control);
        }
        super::production_effects::adapt(&mut result);
        Ok(result)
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
            .entries
            .iter()
            .find(|image| image.handle == token && image.generation == control.generation)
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
            let app = args["app"].as_str();
            let handle = args["nativeImageHandle"].as_str();
            match (app, handle) {
                (Some(_), None) | (None, Some(_)) => {}
                _ => {
                    return Err(JsError::new(
                        "invalid_input",
                        "pixel requires one image source",
                    ));
                }
            }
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
                .entries
                .iter()
                .find(|image| {
                    image.generation == control.generation
                        && (app.is_some_and(|key| image.app == key)
                            || handle.is_some_and(|key| image.handle == key))
                })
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
        // Bytes travel only through the binary capture channel, never a huge JSON number array.
        self.prepare_result_images(data, control, operation.is_some())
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
        let (image, mut metadata, pair) = match response {
            EngineResponse::Perception(result) => {
                let observation = result.observation.observation_id.clone();
                let screenshot = result.screenshot.ok_or_else(|| {
                    JsError::new("capture_unavailable", "paired capture returned no image")
                })?;
                let capture = screenshot.capture_id.clone();
                let metadata =
                    json!({"observation":result.observation,"ocr":result.ocr,"marks":result.marks});
                (screenshot, metadata, Some((observation, capture)))
            }
            EngineResponse::Image(image) => (image, json!({}), None),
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
        let handle = uuid::Uuid::new_v4().to_string();
        metadata["imageHandle"] = json!(&handle);
        let image = JsImage {
            bytes: image.data,
            mime_type,
            metadata,
        };
        // Retain at most four bounded images. App identity and generation both scope pixels.
        let mut cache = self.images.lock().expect("JS images");
        cache.admit_generation(control)?;
        let images = &mut cache.entries;
        images.retain(|image| image.app != app);
        if images.len() >= 4 {
            images.remove(0);
        }
        images.push(StoredImage {
            app,
            handle,
            generation: control.generation,
            image: image.clone(),
            authority_pair: pair.map(|(observation, capture)| (observation, Some(capture))),
        });
        drop(cache);
        control.check()?;
        Ok(image)
    }
}
