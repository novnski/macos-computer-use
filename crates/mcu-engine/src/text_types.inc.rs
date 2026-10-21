/// One observed, focused text edit. The request text is intentionally omitted from Debug.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TypeTextOptions {
    pub observation_id: String,
    pub text: String,
    #[serde(default)]
    pub mode: TypeTextMode,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub text_route: TextRoute,
    #[serde(default)]
    pub expected_element_id: Option<String>,
}

impl std::fmt::Debug for TypeTextOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TypeTextOptions")
            .field("observation_id", &self.observation_id)
            .field("text", &"[REDACTED]")
            .field("mode", &self.mode)
            .field("overwrite", &self.overwrite)
            .field("text_route", &self.text_route)
            .field("expected_element_id", &self.expected_element_id)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TypeTextMode {
    #[default]
    Insert,
    Replace,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextRoute {
    #[default]
    Auto,
    Accessibility,
    Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextDeliveryRoute {
    Accessibility,
    Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TypingVerification {
    Exact,
    Unconfirmed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedTextResult {
    /// Metadata only. The prior text remains in the observation and never enters telemetry.
    pub previous_length: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingResult {
    pub mode: TypeTextMode,
    pub route: TextDeliveryRoute,
    pub verified: bool,
    pub verification: TypingVerification,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaced: Option<ReplacedTextResult>,
}
