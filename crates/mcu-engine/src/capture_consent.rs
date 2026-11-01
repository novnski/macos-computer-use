use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub accessibility: bool,
    pub screen_recording: bool,
    /// Permission reads never request a grant or capture. Internal checks retain last evidence;
    /// explicit EngineRequest::Permissions refreshes the bounded confirmation probe.
    pub passive: bool,
    #[serde(default)]
    pub screen_capture: CaptureConsentStatus,
    /// Operator's persistent scripts default; permission reads never request Automation.
    #[serde(default)]
    pub automation_prompt: AutomationPromptDefault,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutomationPromptDefault {
    Allow,
    #[default]
    Never,
}

/// Passive evidence, never a claim that macOS recorded the user's Allow or Deny choice.
/// No window identity, prompt content, button label or localized system error is retained.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureConsentStatus {
    pub prompt: CapturePromptState,
    pub unresolved: bool,
    pub recovered_pending: bool,
    pub last_capture: CaptureConsentOutcome,
    pub observer_active: bool,
    pub persistence_available: bool,
    pub user_choice: CaptureUserChoice,
}

impl Default for CaptureConsentStatus {
    fn default() -> Self {
        Self {
            prompt: CapturePromptState::Indeterminate,
            unresolved: false,
            recovered_pending: false,
            last_capture: CaptureConsentOutcome::NotAttempted,
            observer_active: false,
            persistence_available: false,
            user_choice: CaptureUserChoice::Unverified,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CapturePromptState {
    Visible,
    Absent,
    Indeterminate,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureConsentOutcome {
    NotAttempted,
    Succeeded,
    Declined,
    Error,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureUserChoice {
    /// Public capture/AX APIs cannot establish which button the user chose.
    Unverified,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureProbeResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pixel_width: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pixel_height: Option<usize>,
    pub capture_attempted: bool,
    pub usable: bool,
    pub outcome: String,
    pub confirmation: CaptureConsentStatus,
}
