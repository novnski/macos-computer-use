//! Typed native engine boundary shared by the future GPUI app and external transports.
//!
//! Phase 2 intentionally starts with side-effect-free reads. Permission probes never request a
//! grant and app discovery never activates an application. Mutations remain owned by Swift until
//! their observation, consent and uncertain-outcome contracts are ported and gated.

use mcu_protocol::{Outcome, TraceContext};
use mcu_telemetry::{SafeLabel, Telemetry};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method")]
pub enum EngineRequest {
    Snapshot,
    Permissions,
    Applications,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "method", content = "data")]
pub enum EngineResponse {
    Snapshot(EngineSnapshot),
    Permissions(Permissions),
    Applications(ApplicationSnapshot),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineSnapshot {
    pub runtime: String,
    pub phase: String,
    pub platform: PlatformCapabilities,
    pub permissions: Permissions,
    pub applications: ApplicationSnapshot,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformCapabilities {
    pub os: String,
    pub architecture: String,
    pub os_version: String,
    pub accessibility_api: bool,
    pub screen_capture_api: bool,
    pub gpui_shell: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub accessibility: bool,
    pub screen_recording: bool,
    /// Permission reads in this phase are passive and never raise a system prompt.
    pub passive: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationSnapshot {
    pub frontmost: Option<RunningApplication>,
    pub running: Vec<RunningApplication>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningApplication {
    pub pid: i32,
    pub name: String,
    pub bundle_id: Option<String>,
    pub active: bool,
    pub activation_policy: ActivationPolicy,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivationPolicy {
    Regular,
    Accessory,
}

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("native engine is available only on macOS")]
    UnsupportedPlatform,
    #[error("native application discovery failed: {0}")]
    ApplicationDiscovery(String),
}

pub trait EngineService: Send + Sync {
    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError>;
}

#[derive(Clone)]
pub struct LocalEngine {
    telemetry: Telemetry,
}

impl LocalEngine {
    pub fn new(telemetry: Telemetry) -> Self {
        Self { telemetry }
    }

    pub fn snapshot(&self, trace: TraceContext) -> Result<EngineSnapshot, EngineError> {
        match self.handle(EngineRequest::Snapshot, trace)? {
            EngineResponse::Snapshot(snapshot) => Ok(snapshot),
            _ => unreachable!("snapshot request returned the wrong response"),
        }
    }
}

impl EngineService for LocalEngine {
    fn handle(
        &self,
        request: EngineRequest,
        trace: TraceContext,
    ) -> Result<EngineResponse, EngineError> {
        let operation = match request {
            EngineRequest::Snapshot => "engine.snapshot",
            EngineRequest::Permissions => "engine.permissions",
            EngineRequest::Applications => "engine.applications",
        };
        let mut span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace);
        let result = match request {
            EngineRequest::Snapshot => native::snapshot().map(EngineResponse::Snapshot),
            EngineRequest::Permissions => Ok(EngineResponse::Permissions(native::permissions())),
            EngineRequest::Applications => native::applications().map(EngineResponse::Applications),
        };
        match &result {
            Ok(EngineResponse::Snapshot(snapshot)) => {
                span.count("applications", snapshot.applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Applications(applications)) => {
                span.count("applications", applications.running.len() as u64);
                span.finish(Outcome::Success, None);
            }
            Ok(EngineResponse::Permissions(_)) => span.finish(Outcome::Success, None),
            Err(_) => span.finish(
                Outcome::Error,
                Some(SafeLabel::from_static("native_read_failed")),
            ),
        }
        result
    }
}

#[cfg(target_os = "macos")]
mod native {
    use accessibility_sys::AXIsProcessTrusted;
    use core_graphics::access::ScreenCaptureAccess;
    use objc2_app_kit::{NSApplicationActivationPolicy, NSRunningApplication, NSWorkspace};
    use objc2_foundation::NSProcessInfo;

    use super::{
        ActivationPolicy, ApplicationSnapshot, EngineError, EngineSnapshot, Permissions,
        PlatformCapabilities, RunningApplication,
    };

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Ok(EngineSnapshot {
            runtime: "rust".to_string(),
            phase: "native_read_path".to_string(),
            platform: platform(),
            permissions: permissions(),
            applications: applications()?,
        })
    }

    pub fn platform() -> PlatformCapabilities {
        let version = NSProcessInfo::processInfo()
            .operatingSystemVersionString()
            .to_string();
        let architecture = match std::env::consts::ARCH {
            "aarch64" => "arm64",
            value => value,
        };
        PlatformCapabilities {
            os: "macos".to_string(),
            architecture: architecture.to_string(),
            os_version: format!("macOS {version}"),
            accessibility_api: true,
            screen_capture_api: true,
            gpui_shell: true,
        }
    }

    pub fn permissions() -> Permissions {
        // SAFETY: AXIsProcessTrusted is a parameterless, read-only system permission query.
        let accessibility = unsafe { AXIsProcessTrusted() };
        Permissions {
            accessibility,
            screen_recording: ScreenCaptureAccess.preflight(),
            passive: true,
        }
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        let workspace = NSWorkspace::sharedWorkspace();
        let frontmost = workspace
            .frontmostApplication()
            .as_deref()
            .and_then(application);
        let mut running = workspace
            .runningApplications()
            .iter()
            .filter_map(|app| application(&app))
            .collect::<Vec<_>>();
        running.sort_by(|left, right| {
            left.name
                .to_ascii_lowercase()
                .cmp(&right.name.to_ascii_lowercase())
                .then_with(|| left.pid.cmp(&right.pid))
        });
        Ok(ApplicationSnapshot { frontmost, running })
    }

    fn application(app: &NSRunningApplication) -> Option<RunningApplication> {
        let activation_policy = match app.activationPolicy() {
            NSApplicationActivationPolicy::Regular => ActivationPolicy::Regular,
            NSApplicationActivationPolicy::Accessory => ActivationPolicy::Accessory,
            _ => return None,
        };
        let pid = app.processIdentifier();
        let name = app.localizedName()?.to_string();
        if pid <= 0 || name.trim().is_empty() {
            return None;
        }
        Some(RunningApplication {
            pid,
            name,
            bundle_id: app.bundleIdentifier().map(|value| value.to_string()),
            active: app.isActive(),
            activation_policy,
        })
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    use super::{ApplicationSnapshot, EngineError, EngineSnapshot, Permissions};

    pub fn snapshot() -> Result<EngineSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }

    pub fn permissions() -> Permissions {
        Permissions {
            accessibility: false,
            screen_recording: false,
            passive: true,
        }
    }

    pub fn applications() -> Result<ApplicationSnapshot, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
}
