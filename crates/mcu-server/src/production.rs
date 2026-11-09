use super::MigrationServer;
use mcu_engine::{ActionContractOptions, EngineRequest, EngineResponse};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

pub type PublicResult<T> = Result<T, PublicError>;

pub struct PublicError {
    pub code: String,
    pub message: String,
    pub details: Value,
}

impl PublicError {
    pub fn invalid(message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            code: "invalid_input".into(),
            message: super::production_errors::message("invalid_input", &message),
            details: json!({"delivery":"not_delivered"}),
        }
    }
    pub fn unsupported(feature: &str) -> Self {
        Self {
            code: "unsupported_api".into(),
            message: format!("{feature} is unavailable; no action was sent"),
            details: json!({"feature":feature,"runtime":"rust","delivery":"not_delivered"}),
        }
    }
    pub fn result(self) -> CallToolResult {
        let output = json!({"ok":false,"error":{"code":self.code,"message":self.message,"details":self.details}});
        let mut result = CallToolResult::error(vec![ContentBlock::text(output.to_string())]);
        result.structured_content = Some(output);
        result
    }
}

pub fn success(mut data: Value) -> CallToolResult {
    use base64::Engine as _;
    super::production_effects::adapt(&mut data);
    let images = super::production_images::extract(&mut data);
    let output = json!({"ok":true,"data":data});
    let mut result = CallToolResult::success(vec![ContentBlock::text(output.to_string())]);
    result.structured_content = Some(output);
    match images {
        Ok(images) => {
            for image in images {
                result.content.push(ContentBlock::image(
                    base64::engine::general_purpose::STANDARD.encode(image.bytes.as_ref()),
                    image.mime_type,
                ));
            }
        }
        Err(error) => {
            super::production_publication::output_failed();
            result.is_error = Some(true);
            result.content.push(ContentBlock::text(format!(
                "{}: {}; preserve action result and never replay",
                error.code, error.message
            )));
        }
    }
    result
}

pub fn text<'a>(args: &'a Value, key: &str) -> PublicResult<&'a str> {
    args[key]
        .as_str()
        .ok_or_else(|| PublicError::invalid(format!("{key} is required")))
}

pub fn refuse_options(args: &Value, names: &[&str]) -> PublicResult<()> {
    for name in names {
        if args
            .get(*name)
            .is_some_and(|value| !value.is_null() && value != &Value::Bool(false))
        {
            return Err(PublicError::unsupported(name));
        }
    }
    Ok(())
}

pub fn target(app: &str) -> Value {
    serde_json::to_value(super::app_target(app.to_owned())).expect("app target serializes")
}

pub fn protect_quit_args(args: &mut Value) -> PublicResult<()> {
    let mut protected = args
        .get("protectedPids")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for pid in ancestor_pids() {
        let pid = json!(pid);
        if !protected.contains(&pid) {
            protected.push(pid);
        }
    }
    if protected.len() > 256 {
        return Err(PublicError::invalid("too many protectedPids"));
    }
    args["protectedPids"] = Value::Array(protected);
    Ok(())
}

fn ancestor_pids() -> Vec<i32> {
    let mut result = Vec::new();
    let mut pid = std::process::id() as i32;
    for _ in 0..32 {
        if pid <= 1 || result.contains(&pid) {
            break;
        }
        result.push(pid);
        #[cfg(target_os = "macos")]
        {
            let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
            let expected = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
            // The public process API initializes exactly one fixed-size BSD info record.
            let count = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    info.as_mut_ptr().cast(),
                    expected,
                )
            };
            if count != expected {
                break;
            }
            pid = unsafe { info.assume_init() }.pbi_ppid as i32;
        }
        #[cfg(not(target_os = "macos"))]
        {
            pid = 1;
        }
    }
    result
}

impl MigrationServer {
    pub(super) async fn public_request(
        &self,
        method: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<EngineResponse> {
        let Value::Object(mut args) = args else {
            return Err(PublicError::invalid("engine arguments must be an object"));
        };
        args.insert("method".into(), json!(method));
        let request: EngineRequest =
            serde_json::from_value(Value::Object(args)).map_err(|error| {
                PublicError::invalid(format!("unsupported {method} arguments: {error}"))
            })?;
        self.public_engine_request(request, cancellation).await
    }

    pub(super) async fn public_engine_request(
        &self,
        request: EngineRequest,
        cancellation: CancellationToken,
    ) -> PublicResult<EngineResponse> {
        // Structured actions (shortcuts, scripts) report `none` when nothing ran or reached the
        // target (docs/features/structured-actions.md); keep that answer.
        let structured = matches!(request, EngineRequest::Structured(_));
        self.cancellable_engine_call(request, super::request_trace(), cancellation)
            .await
            .map_err(|error| {
                let mut details = error.details().cloned().unwrap_or_else(|| json!({}));
                let nothing_ran = structured && details["outcome"] == "none";
                if let Some(object) = details.as_object_mut() {
                    if !nothing_ran {
                        object.insert("outcome".into(), json!(error.outcome()));
                    }
                    object.insert("replay".into(), json!(false));
                    if let Some(reason) =
                        super::production_errors::reason(error.code(), &error.to_string())
                    {
                        object.insert("reason".into(), json!(reason));
                    }
                }
                PublicError {
                    code: super::production_errors::code(error.code()).into(),
                    message: super::production_errors::message(error.code(), &error.to_string()),
                    details,
                }
            })
    }

    pub(super) async fn public_data(
        &self,
        method: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<Value> {
        let response = self.public_request(method, args, cancellation).await?;
        public_response_data(response)
    }

    pub(super) async fn public_typed_action_data(
        &self,
        request: EngineRequest,
        source: &Value,
        cancellation: CancellationToken,
    ) -> PublicResult<Value> {
        let options = serde_json::from_value(public_action_options(source)).map_err(|error| {
            PublicError::invalid(format!("unsupported action_contract arguments: {error}"))
        })?;
        let response = self
            .public_engine_request(
                EngineRequest::ActionContract(ActionContractOptions {
                    request: Box::new(request),
                    options,
                }),
                cancellation,
            )
            .await?;
        public_response_data(response)
    }

    pub(super) async fn public_action_data(
        &self,
        method: &str,
        fields: Value,
        source: &Value,
        cancellation: CancellationToken,
    ) -> PublicResult<Value> {
        let mut request = fields;
        request["method"] = json!(method);
        let options = public_action_options(source);
        self.public_data(
            "action_contract",
            json!({"request":request,"options":options}),
            cancellation,
        )
        .await
    }

    pub(super) async fn production_call(
        &self,
        name: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> (
        CallToolResult,
        Vec<super::js_output_shape::JsPublication>,
        bool,
    ) {
        let args = match self.catalog.normalize(name, args) {
            Ok(args) => args,
            Err(error) => return (PublicError::invalid(error).result(), vec![], false),
        };
        if name == "js" {
            let code = args["code"].as_str().unwrap_or("").to_owned();
            return self
                .rust_js_with_publication(
                    super::Parameters(super::RustJsParams {
                        code,
                        timeout_ms: args["timeout_ms"].as_u64(),
                        title: args["title"].as_str().map(str::to_owned),
                    }),
                    cancellation,
                )
                .await;
        }
        let image_cancellation = cancellation.clone();
        let result = match name {
            "js_reset" => {
                self.javascript.reset();
                match self.javascript_settled().await {
                    Ok(()) => CallToolResult::success(vec![ContentBlock::text(
                        "JavaScript runtime reset. Existing apps and browser tabs remain open.",
                    )]),
                    Err(error) => CallToolResult::error(vec![ContentBlock::text(format!(
                        "reset_unconfirmed: {}",
                        error.message
                    ))]),
                }
            }
            _ => match self.production_native(name, args, cancellation).await {
                Ok(result) => super::production_observations::compact_successor(result),
                Err(error) => error.result(),
            },
        };
        let result = self
            .prepare_artifact_result(name, result, image_cancellation)
            .await;
        (result, vec![], false)
    }

    pub(super) async fn production_native(
        &self,
        name: &str,
        args: Value,
        cancellation: CancellationToken,
    ) -> PublicResult<CallToolResult> {
        if matches!(
            name,
            "macos_click"
                | "macos_type_text"
                | "macos_press_key"
                | "macos_scroll"
                | "macos_drag"
                | "macos_move"
                | "macos_set_value"
                | "macos_select_text"
                | "macos_secondary_action"
                | "macos_context_menu"
                | "macos_scroll_to"
        ) {
            return self.production_action(name, args, cancellation).await;
        }
        self.production_read(name, args, cancellation).await
    }
}

fn public_response_data(response: EngineResponse) -> PublicResult<Value> {
    super::production_publication::stage_response(&response);
    let mut response =
        serde_json::to_value(response).map_err(|error| PublicError::invalid(error.to_string()))?;
    let mut data = response
        .get_mut("data")
        .map(Value::take)
        .unwrap_or_else(|| json!({}));
    super::production_observations::prioritize_action_additions(&mut data);
    super::production_observations::adapt(&mut data);
    super::production_windows::adapt(&mut data);
    Ok(data)
}

fn public_action_options(source: &Value) -> Value {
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
        if let Some(value) = source.get(key) {
            options[key] = value.clone();
        }
    }
    if source["delivery"] == "foreground" && source["foreground"] != "lease" {
        options["foregroundAuto"] = json!(true);
    }
    options
}
