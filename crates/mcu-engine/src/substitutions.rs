//! Independent, crash-recoverable owner for one app's substitution preferences.
//!
//! The guard receives a bundle domain and lifetime only. Text being typed never crosses its pipe
//! and never enters its journal. The journal contains exact app-domain property-list values so an
//! absent key, an integer and a boolean are restored as distinct states.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[cfg(not(target_os = "macos"))]
use crate::{EngineError, RunningApplication};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubstitutionReport {
    pub suspension: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    pub suspended: Vec<String>,
    pub already_off: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restoration: Option<String>,
    pub keys: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl SubstitutionReport {
    fn skipped(status: &str, domain: Option<String>) -> Self {
        Self {
            suspension: status.to_owned(),
            domain,
            suspended: Vec::new(),
            already_off: Vec::new(),
            restoration: None,
            keys: BTreeMap::new(),
            reason: None,
        }
    }

    pub fn restoration_confirmed(&self) -> bool {
        self.restoration
            .as_deref()
            .is_none_or(|value| value == "restored")
    }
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
#[path = "substitutions/platform.rs"]
mod platform;

#[cfg(target_os = "macos")]
pub use platform::{SubstitutionSuspension, recover_abandoned, run_guard_stdio};

#[cfg(not(target_os = "macos"))]
pub struct SubstitutionSuspension;

#[cfg(not(target_os = "macos"))]
impl SubstitutionSuspension {
    pub fn begin(
        _: &RunningApplication,
        _: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(Option<Self>, SubstitutionReport), EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
    pub fn finish(self) -> SubstitutionReport {
        SubstitutionReport::skipped("unavailable_platform", None)
    }
}

#[cfg(not(target_os = "macos"))]
pub fn recover_abandoned() -> Vec<RecoveryReport> {
    Vec::new()
}

#[cfg(not(target_os = "macos"))]
pub fn run_guard_stdio() -> i32 {
    1
}
