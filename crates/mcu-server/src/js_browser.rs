use super::js_native::NativeJsBridge;
use mcu_browser::{BrowserControl, BrowserError};
use mcu_js::{JsCallContext, JsError, JsImage};
use serde_json::{Value, json};
use std::time::Instant;
use tokio_util::sync::CancellationToken;
static FEEDBACK_SLOTS: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>> =
    std::sync::OnceLock::new();

fn operation(method: &str, args: &Value) -> Option<&'static str> {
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
        _ => None,
    }
}
fn error(error: BrowserError) -> JsError {
    let not_delivered = matches!(
        &error,
        BrowserError::Policy(_)
            | BrowserError::Scope(_)
            | BrowserError::Unsupported
            | BrowserError::Cancelled
            | BrowserError::Timeout
            | BrowserError::Busy
            | BrowserError::Operation {
                uncertain: false,
                ..
            }
    );
    JsError::new("browser_error",error.to_string()).with_details(json!({"delivery":if not_delivered{"not_delivered"}else{"unknown"},"requiresObservation":true}))
}

impl NativeJsBridge {
    pub(super) fn browser_call(
        &self,
        method: &str,
        args: Value,
        control: &JsCallContext,
    ) -> Result<Value, JsError> {
        control.check()?;
        let feedback_operation = operation(method, &args);
        let feedback_pid = self.browser.feedback_pid(&args, control.generation);
        let clipboard = if method == "browser.request" {
            match args["operation"].as_str() {
                Some("clipboard_read") => Some(None),
                Some("clipboard_write") => Some(Some(
                    args["params"]["text"]
                        .as_str()
                        .ok_or_else(|| {
                            JsError::new("invalid_input", "clipboard write requires text")
                        })?
                        .to_owned(),
                )),
                _ => None,
            }
        } else {
            None
        };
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
        if let Some(text) = clipboard
            && let Ok(authorization) = &result
        {
            result = if authorization["authorized"] == true {
                match feedback_pid {
                    Some(browser_pid) => match self.request_controlled(
                        mcu_engine::EngineRequest::BrowserClipboard {
                            browser_pid,
                            text,
                            authority: self.browser.authority_identity().unwrap_or("").to_owned(),
                        },
                        control,
                        std::time::Duration::ZERO,
                        None,
                    ) {
                        Ok(mcu_engine::EngineResponse::BrowserClipboard { text }) => {
                            Ok(json!({"text":text,"delivery":"delivered_unverified"}))
                        }
                        Ok(_) => Err(JsError::new(
                            "runtime_failure",
                            "unexpected clipboard reply; do not replay",
                        )),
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
            .filter(|_| args.as_object().is_some_and(|map| map.len() == 1))
            .ok_or_else(|| {
                JsError::new(
                    "invalid_input",
                    "browser capture expects only browserHandle",
                )
            })?;
        let cancellation = CancellationToken::new();
        let image=self.runtime.block_on(async {
            let future=self.browser.capture(json!({"handle":handle}),control.generation,BrowserControl{deadline:control.deadline.saturating_duration_since(Instant::now()),cancellation:cancellation.clone()});
            tokio::pin!(future);
            tokio::select! {
                result=&mut future=>result.map_err(error),
                _=async {tokio::select!{_=control.cancellation.cancelled()=>{},_=control.lifetime.cancelled()=>{},_=control.reset_cancellation.cancelled()=>{},_=tokio::time::sleep_until(control.deadline.into())=>{}}}=>{
                    cancellation.cancel();Err(control.check().err().unwrap_or_else(||JsError::new("cancelled","browser capture cancelled")))
                }
            }
        })?;
        control.check()?;
        Ok(JsImage {
            bytes: image.png,
            mime_type: "image/png",
            metadata: json!({"width":image.width,"height":image.height,"redactions":image.redactions,"source":"browser"}),
        })
    }
}
