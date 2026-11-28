//! Keep documented public error spellings; migration tools retain engine diagnostic names.
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{Value, json};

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
            message: self::message("invalid_input", &message),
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

pub fn code(code: &str) -> &str {
    match code {
        "accessibility_not_allowed" => "accessibility_permission_required",
        "screen_recording_not_allowed" => "screen_recording_permission_required",
        "application_not_found" => "app_not_running",
        "application_ambiguous" => "ambiguous_app",
        "worker_ui_protected" => "consent_denied",
        _ => code,
    }
}

/// Documented `details.reason` for a user's block or never-capture refusal. `worker_ui_protected`
/// also maps to `consent_denied`, but it is no user choice, so it is read from the raw code.
pub fn reason(raw_code: &str, text: &str) -> Option<String> {
    match raw_code {
        "consent_denied" => Some("blocked_by_user".into()),
        "capture_excluded" => text
            .split_once("never-capture list (")
            .and_then(|(_, rest)| rest.split_once(')'))
            .map(|(reason, _)| reason.to_owned()),
        _ => None,
    }
}

pub fn message(raw_code: &str, text: &str) -> String {
    let raw = format!("{raw_code}: ");
    let public = format!("{}: ", code(raw_code));
    let mut message = text;
    while let Some(rest) = message
        .strip_prefix(&raw)
        .or_else(|| message.strip_prefix(&public))
    {
        message = rest;
    }
    message.to_owned()
}
