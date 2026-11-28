//! Pipe protocol and durable restoration for app-domain substitution preferences.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const KEYS: [&str; 10] = [
    "NSAutomaticSpellingCorrectionEnabled",
    "NSAutomaticTextReplacementEnabled",
    "NSAutomaticQuoteSubstitutionEnabled",
    "NSAutomaticDashSubstitutionEnabled",
    "NSAutomaticPeriodSubstitutionEnabled",
    "NSAutomaticCapitalizationEnabled",
    "WebAutomaticSpellingCorrectionEnabled",
    "WebAutomaticTextReplacementEnabled",
    "WebAutomaticQuoteSubstitutionEnabled",
    "WebAutomaticDashSubstitutionEnabled",
];

#[derive(Serialize, Deserialize)]
pub struct GuardRequest {
    pub domain: String,
    pub seconds: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum GuardEvent {
    Ready {
        suspended: Vec<String>,
        #[serde(rename = "alreadyOff")]
        already_off: Vec<String>,
    },
    Finished {
        reason: String,
        restoration: BTreeMap<String, String>,
    },
    Error {
        code: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryReport {
    pub domain: String,
    pub owner_pid: i32,
    pub restoration: String,
    pub keys: BTreeMap<String, String>,
}

#[cfg(target_os = "macos")]
mod platform;

#[cfg(target_os = "macos")]
pub use platform::{recover_abandoned, run_guard_stdio, valid_domain};

#[cfg(not(target_os = "macos"))]
pub fn recover_abandoned() -> Vec<RecoveryReport> {
    Vec::new()
}

#[cfg(not(target_os = "macos"))]
pub fn run_guard_stdio() -> i32 {
    1
}
