use super::js_native::NativeJsBridge;
use mcu_browser::{BrowserControl, BrowserError};
use mcu_js::{JsCallContext, JsError, JsImage};
use serde_json::{Value, json};
use std::time::Instant;
use tokio_util::sync::CancellationToken;
static FEEDBACK_SLOTS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
    std::sync::OnceLock::new();

fn operation(method: &str, args: &Value) -> Option<&'static str> {
    if method == "browser.close" {
        return Some("browser.close");
    }
    if method == "browser.get" && args["isolated"] == true {
        return Some("browser.launch");
    }
    if method != "browser.request" {
        return None;
    }
    match args["operation"].as_str()? {
        "download" => Some("browser.download"),
        "keypress" => Some("browser.keypress"),
        "clipboard_write" => Some("browser.clipboard_write"),
        "new_tab" => Some("browser.new_tab"),
        "close" => Some("browser.close"),
        "goto" => Some("browser.goto"),
        "back" => Some("browser.back"),
        "forward" => Some("browser.forward"),
        "reload" => Some("browser.reload"),
        "click" => Some("browser.click"),
        "fill" => Some("browser.fill"),
        "type" => Some("browser.type"),
        "select" => Some("browser.select"),
        "check" => Some("browser.check"),
        "uncheck" => Some("browser.uncheck"),
        "scroll" => Some("browser.scroll"),
        "mark" => Some("browser.mark"),
        "name_session" => Some("browser.name_session"),
        "resolve_dialog" => Some("browser.resolve_dialog"),
        "locator"
            if [
                "click",
                "dblclick",
                "hover",
                "focus",
                "blur",
                "fill",
                "type",
                "press",
                "check",
                "uncheck",
                "selectOption",
                "scroll",
                "scrollBy",
                "selectText",
                "pasteHTML",
                "dispatchEvent",
                "setInputFiles",
            ]
            .contains(&args["params"]["method"].as_str().unwrap_or(""))
                || args["params"]["method"] == "fileChooser"
                    && ["arm", "cancel"]
                        .contains(&args["params"]["action"].as_str().unwrap_or(""))
                || args["params"]["method"] == "probeOverlay" =>
        {
            Some("browser.locator")
        }
        "evaluate"
            if ![
                "poll",
                "getProperties",
                "backendHandle",
                "elementRef",
                "handleFrame",
                "dispose",
            ]
            .contains(&args["params"]["method"].as_str().unwrap_or("evaluate")) =>
        {
            Some("browser.evaluate")
        }
        "input" => Some("browser.input"),
        "route" => Some("browser.route"),
        "cdp" => Some("browser.cdp"),
        "trace_start" | "trace_stop" => Some("browser.trace"),
        "network_start" | "network_stop" => Some("browser.network"),
        "recording_start" | "recording_stop" => Some("browser.recording"),
        "content_export" => Some("browser.content_export"),
        "snapshot_export" => Some("browser.snapshot_export"),
        "download_media" => Some("browser.download_media"),
        "clipboard_write_items" => Some("browser.clipboard_write"),
        "download_arm" | "download_cancel" => Some("browser.download"),
        "download_artifact"
            if ["delete", "save_as"].contains(&args["params"]["action"].as_str().unwrap_or("")) =>
        {
            Some("browser.download_artifact")
        }
        _ => None,
    }
}
fn error(error: BrowserError) -> JsError {
    let not_delivered = matches!(
        &error,
        BrowserError::Policy(_)
            | BrowserError::Scope(_)
            | BrowserError::Unsupported
            | BrowserError::Busy
            | BrowserError::Operation {
                uncertain: false,
                ..
            }
    );
    JsError::new("browser_error",error.to_string()).with_details(json!({"delivery":if not_delivered{"not_delivered"}else{"unknown"},"requiresObservation":true}))
}

impl NativeJsBridge {
    pub(super) fn stage_browser_upload(
        &self,
        mut args: Value,
        bytes: Vec<u8>,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        control.check()?;
        let object = args
            .as_object_mut()
            .ok_or_else(|| JsError::new("invalid_input", "upload metadata must be an object"))?;
        let handle = object
            .remove("browserHandle")
            .filter(Value::is_string)
            .ok_or_else(|| {
                JsError::new("invalid_input", "upload requires an owned browserHandle")
            })?;
        object.insert("handle".into(), handle);
        let cancellation = CancellationToken::new();
        let effect = control.begin_effect("browser.stage_upload")?;
        let result=self.runtime.block_on(async{
            let staged=self.browser.stage_upload(args,bytes,control.generation,BrowserControl{deadline:control.deadline.saturating_duration_since(Instant::now()),cancellation:cancellation.clone()});
            tokio::pin!(staged);
            tokio::select!{
                result=&mut staged=>result.map_err(error),
                _=async{tokio::select!{_=control.cancellation.cancelled()=>{},_=control.lifetime.cancelled()=>{},_=control.reset_cancellation.cancelled()=>{},_=tokio::time::sleep_until(control.deadline.into())=>{}}}=>{
                    cancellation.cancel();
                    match tokio::time::timeout(std::time::Duration::from_secs(5),&mut staged).await{
                        Ok(result)=>result.map_err(error),
                        Err(_)=>Err(JsError::new("cancelled","upload staging did not settle; session cleanup retains ownership")),
                    }
                }
            }
        });
        control.finish_effect(
            effect,
            if result.is_ok() {
                "delivered_unverified"
            } else {
                "unknown"
            },
        );
        control.check()?;
        result
    }
    pub(super) fn browser_call(
        &self,
        method: &str,
        mut args: Value,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        control.check()?;
        let feedback_operation = operation(method, &args);
        let deferred = args["params"]["defer"] == true;
        let feedback_pid = self.browser.feedback_pid(&args, control.generation);
        let clipboard = if method == "browser.request" {
            match args["operation"].as_str() {
                Some("clipboard_read") => Some(json!({"kind":"read_text"})),
                Some("clipboard_read_items") => Some(json!({"kind":"read"})),
                Some("clipboard_write_items") => {
                    Some(json!({"kind":"write","items":args["params"]["items"]}))
                }
                Some("clipboard_write") => Some(json!({"kind":"write_text","text":
                    args["params"]["text"]
                        .as_str()
                        .ok_or_else(|| {
                            JsError::new("invalid_input", "clipboard write requires text")
                        })?
                        .to_owned()
                })),
                _ => None,
            }
        } else {
            None
        };
        if args["operation"] == "clipboard_write_items" {
            // Binary clipboard payloads stay on the engine hop. The extension authorizes
            // the tab scope using bounded metadata and never receives the user's bytes.
            args["params"] = json!({});
        }
        let effect = operation(method, &args)
            .map(|op| control.begin_effect(op))
            .transpose()?;
        let cancellation = CancellationToken::new();
        let mut result=self.runtime.block_on(async {
            let future=self.browser.call(method,args,control.generation,BrowserControl{deadline:control.deadline.saturating_duration_since(Instant::now()),cancellation:cancellation.clone()});
            tokio::pin!(future);
            tokio::select! {
                result=&mut future=>result.map_err(error),
                _=async {tokio::select!{_=control.cancellation.cancelled()=>{},_=control.lifetime.cancelled()=>{},_=control.reset_cancellation.cancelled()=>{},_=tokio::time::sleep_until(control.deadline.into())=>{}}}=>{
                    cancellation.cancel();Err(control.check().err().unwrap_or_else(||JsError::new("cancelled","browser call cancelled; outcome may be unknown")))
                }
            }
        });
        if let Some(operation) = clipboard
            && let Ok(authorization) = &result
        {
            result = if authorization["authorized"] == true {
                match feedback_pid {
                    Some(browser_pid) => match self.request_controlled(
                        serde_json::from_value(json!({"method":"clipboard","browserPid":browser_pid,"operation":operation,"authority":self.browser.authority_identity().unwrap_or("")}))
                            .map_err(|error|JsError::new("invalid_input",format!("invalid clipboard request: {error}")))?,
                        control,
                        std::time::Duration::ZERO,
                        None,
                    ) {
                        Ok(response) => {
                            let mut response=serde_json::to_value(response).map_err(|_|JsError::new("runtime_failure","cannot encode clipboard result"))?;
                            let mut data=response.get_mut("data").map(Value::take).ok_or_else(||JsError::new("runtime_failure","unexpected clipboard reply; do not replay"))?;
                            data["delivery"]=json!("delivered_unverified");Ok(data)
                        }
                        Err(error) => Err(error),
                    },
                    None => Err(JsError::new(
                        "browser_scope_denied",
                        "clipboard requires a connected tab",
                    )),
                }
            } else {
                Err(JsError::new(
                    "browser_scope_denied",
                    "clipboard authorization was not confirmed",
                ))
            };
        }
        if let Some(effect) = effect {
            let delivery = match &result {
                Ok(value) if value["delivery"] == "not_delivered" => "not_delivered",
                Ok(value) if deferred && value.get("jobId").is_some_and(|id| !id.is_null()) => {
                    "unknown"
                }
                Ok(_) => "delivered_unverified",
                Err(error)
                    if error
                        .details
                        .as_ref()
                        .is_some_and(|value| value["delivery"] == "not_delivered") =>
                {
                    "not_delivered"
                }
                Err(_) => "unknown",
            };
            control.finish_effect(effect, delivery);
            if let (Some(pid), Some(operation)) = (feedback_pid, feedback_operation) {
                let caller = self.caller.clone();
                let trace = control.trace.clone();
                let delivery = delivery.to_owned();
                if let Ok(permit) = FEEDBACK_SLOTS
                    .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(16)))
                    .clone()
                    .try_acquire_owned()
                {
                    self.runtime.spawn(async move {
                        let _permit = permit;
                        let _ = caller
                            .call(
                                mcu_engine::EngineRequest::BrowserActivity {
                                    browser_pid: pid,
                                    operation: operation.into(),
                                    delivery,
                                },
                                trace,
                                CancellationToken::new(),
                                Some(Instant::now() + std::time::Duration::from_millis(500)),
                                std::time::Duration::ZERO,
                            )
                            .await;
                    });
                }
            }
        }
        control.check()?;
        result
    }
    pub(super) fn browser_capture(
        &self,
        args: Value,
        control: &JsCallContext,
    ) -> Result<JsImage, JsError> {
        control.check()?;
        let handle = args
            .get("browserHandle")
            .and_then(Value::as_str)
            .filter(|_| {
                args.as_object().is_some_and(|map| {
                    map.keys().all(|key| {
                        [
                            "browserHandle",
                            "fullPage",
                            "clip",
                            "locator",
                            "frame",
                            "ref",
                        ]
                        .contains(&key.as_str())
                    })
                })
            })
            .ok_or_else(|| {
                JsError::new(
                    "invalid_input",
                    "browser capture accepts browserHandle, fullPage, clip, locator and frame",
                )
            })?;
        let mut capture_args = args.clone();
        capture_args
            .as_object_mut()
            .unwrap()
            .remove("browserHandle");
        capture_args["handle"] = json!(handle);
        let cancellation = CancellationToken::new();
        let image=self.runtime.block_on(async {
            let future=self.browser.capture(capture_args,control.generation,BrowserControl{deadline:control.deadline.saturating_duration_since(Instant::now()),cancellation:cancellation.clone()});
            tokio::pin!(future);
            tokio::select! {
                result=&mut future=>result.map_err(error),
                _=async {tokio::select!{_=control.cancellation.cancelled()=>{},_=control.lifetime.cancelled()=>{},_=control.reset_cancellation.cancelled()=>{},_=tokio::time::sleep_until(control.deadline.into())=>{}}}=>{
                    cancellation.cancel();Err(control.check().err().unwrap_or_else(||JsError::new("cancelled","browser capture cancelled")))
                }
            }
        })?;
        control.check()?;
        let provenance = image
            .provenance
            .ok_or_else(|| JsError::new("stale_image", "browser screenshot has no live source"))?;
        provenance.validate().map_err(error)?;
        Ok(JsImage {
            bytes: image.png.into(),
            provenance: Some(std::sync::Arc::new(BrowserImageValidation(provenance))),
            mime_type: "image/png",
            metadata: json!({"width":image.width,"height":image.height,"redactions":image.redactions,"source":"browser"}),
        })
    }
}

struct BrowserImageValidation(mcu_browser::BrowserImageProvenance);
impl mcu_js::JsImageProvenance for BrowserImageValidation {
    fn validate(&self) -> Result<(), JsError> {
        self.0.validate().map_err(error)
    }
}
