//! The error a JavaScript cell or binding returns.
use serde_json::Value as JsonValue;

#[derive(Clone, Debug)]
pub struct JsError {
    pub code: &'static str,
    pub message: String,
    pub details: Option<JsonValue>,
}
impl JsError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: JsonValue) -> Self {
        self.details = Some(details);
        self
    }
}
