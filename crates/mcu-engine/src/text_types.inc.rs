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
    pub disable_substitutions: bool,
    #[serde(default)]
    /// Foreground lease activation/restoration are synchronous macOS calls. The 20-second
    /// action ceiling governs cooperative checkpoints and passive reads, not an AX call that
    /// macOS ignores after it starts; uncertain dispatched input is never replayed.
    pub delivery: KeyDelivery,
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
            .field("disable_substitutions", &self.disable_substitutions)
            .field("delivery", &self.delivery)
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
    Keys,
    Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextDeliveryRoute {
    Accessibility,
    Keys,
    KeysLines,
    KeysFields,
    Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TypingVerification {
    Exact,
    Unconfirmed,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatibilityPreviousText {
    pub previous_text: String,
    pub previous_length: usize,
    pub previous_truncated: bool,
}

impl std::fmt::Debug for CompatibilityPreviousText {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompatibilityPreviousText")
            .field("previous_text", &"[REDACTED]")
            .field("previous_length", &self.previous_length)
            .field("previous_truncated", &self.previous_truncated)
            .finish()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedTextResult {
    /// The direct Rust interface reports the prior UTF-16 length only.
    pub previous_length: usize,
    /// Populated only by the public compatibility route after non-secure validation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility: Option<CompatibilityPreviousText>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingResult {
    pub mode: TypeTextMode,
    pub route: TextDeliveryRoute,
    pub verified: bool,
    pub verification: TypingVerification,
    /// Source UTF-16 units, so a normalized CRLF still counts as two requested units.
    pub total_utf16_units: usize,
    pub posted_utf16_units: usize,
    pub confirmed_utf16_units: usize,
    pub segments_posted: usize,
    pub control_keys_posted: usize,
    pub focus_transitions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replaced: Option<ReplacedTextResult>,
}
