use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use accessibility::{AXUIElement, AXUIElementAttributes};
use core_foundation::{
    base::{CFEqual, TCFType},
    string::CFString,
};
use serde::{Deserialize, Serialize};

use crate::{
    EngineError, ForegroundLeaseResult, RunningApplication,
    focus::{self, FocusGuard},
};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ForegroundMode {
    #[default]
    Never,
    WhenIdle,
    Always,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForegroundPolicyStatus {
    pub mode: ForegroundMode,
    pub idle_seconds: u64,
    pub input_idle_seconds: f64,
    pub allowed_now: bool,
    pub persistent: bool,
    pub changeable_by: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredPolicy {
    mode: ForegroundMode,
    idle_seconds: u64,
}

impl Default for StoredPolicy {
    fn default() -> Self {
        Self {
            mode: ForegroundMode::Never,
            idle_seconds: 30,
        }
    }
}

pub(crate) struct ForegroundPolicy {
    policy: Mutex<StoredPolicy>,
    path: Option<PathBuf>,
}

impl ForegroundPolicy {
    pub(crate) fn new() -> Self {
        let path = std::env::var_os("MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE").map(PathBuf::from);
        let policy = path
            .as_ref()
            .and_then(|path| fs::read(path).ok())
            .and_then(|data| serde_json::from_slice::<StoredPolicy>(&data).ok())
            .map(validated)
            .unwrap_or_default();
        Self {
            policy: Mutex::new(policy),
            path,
        }
    }

    pub(crate) fn set(&self, mode: ForegroundMode, idle_seconds: u64) {
        let policy = validated(StoredPolicy { mode, idle_seconds });
        if self
            .path
            .as_ref()
            .is_none_or(|path| persist(path, policy).is_ok())
        {
            *self
                .policy
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = policy;
        }
    }

    pub(crate) fn status(&self) -> ForegroundPolicyStatus {
        let policy = *self
            .policy
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let idle = input_idle_seconds();
        ForegroundPolicyStatus {
            mode: policy.mode,
            idle_seconds: policy.idle_seconds,
            input_idle_seconds: idle,
            allowed_now: matches!(policy.mode, ForegroundMode::Always)
                || (matches!(policy.mode, ForegroundMode::WhenIdle)
                    && idle >= policy.idle_seconds as f64),
            persistent: self.path.is_some(),
            changeable_by:
                "the user in the app; MCP callers can only read or request authorization"
                    .to_string(),
        }
    }

    pub(crate) fn authorize(&self, operation: &str) -> Result<ForegroundPolicyStatus, EngineError> {
        let status = self.status();
        if status.allowed_now {
            return Ok(status);
        }
        Err(EngineError::ForegroundBlocked(format!(
            "{operation} is not authorized by foreground mode {:?} (idle {:.1}s, requires {}s)",
            status.mode, status.input_idle_seconds, status.idle_seconds
        )))
    }
}

pub(crate) struct ForegroundLease {
    target_pid: i32,
    previous_pid: Option<i32>,
    activated: bool,
    activation_method: String,
    previous_window: Option<AXUIElement>,
    previous_space: Option<crate::native::DesktopSpaceBaseline>,
    restore_intervention: Option<crate::action_contract::RestoreIntervention>,
    operation: &'static str,
    focus_guard: Arc<FocusGuard>,
    policy: Arc<ForegroundPolicy>,
    finished: bool,
}

impl ForegroundLease {
    pub(crate) fn begin(
        policy: Arc<ForegroundPolicy>,
        focus_guard: Arc<FocusGuard>,
        target: &RunningApplication,
        duration: Duration,
        operation: &'static str,
    ) -> Result<Self, EngineError> {
        if let Some((options, control)) = crate::action_contract::current() {
            control.check_before_dispatch()?;
            if focus::frontmost_pid() != Some(target.pid)
                && input_idle_seconds() < options.lease_idle_ms.unwrap_or(2_000) as f64 / 1_000.0
            {
                return Err(EngineError::Remote {
                    code: "user_not_idle".into(),
                    message: "The user became active after lease acquisition; nothing was sent."
                        .into(),
                    outcome: mcu_protocol::Outcome::Refused,
                });
            }
        }
        policy.authorize(operation)?;
        let was_front = focus::frontmost_pid() == Some(target.pid);
        let previous_pid = focus::frontmost_pid().filter(|pid| *pid != target.pid);
        let previous_space = crate::native::desktop_focus_baseline().filter(|baseline| {
            Some(crate::native::desktop_focus_baseline_pid(baseline)) == previous_pid
        });
        let previous_window = if previous_space.is_none() {
            previous_pid.and_then(focused_window)
        } else {
            None
        };
        let restore_intervention = crate::action_contract::restore_intervention();
        if let Some((monitor, status)) = &restore_intervention {
            monitor.validate(status)?;
        }
        policy.authorize(operation)?;
        focus_guard.allow(target.pid, duration.saturating_add(Duration::from_secs(3)));
        let (activated, activation_method) = if focus::frontmost_pid() == Some(target.pid) {
            (true, "already_frontmost".to_string())
        } else {
            focus::activate_pid(target.pid)
        };
        if !activated {
            if let Some(previous) = previous_pid {
                let _ = focus::activate_pid(previous);
            }
            return Err(EngineError::ForegroundActivationFailed);
        }
        Ok(Self {
            target_pid: target.pid,
            previous_pid,
            activated: !was_front,
            activation_method,
            previous_window,
            previous_space,
            restore_intervention,
            operation,
            focus_guard,
            policy,
            finished: false,
        })
    }

    pub(crate) fn checkpoint(&self) -> Result<(), EngineError> {
        self.policy.authorize(self.operation)?;
        if focus::frontmost_pid() != Some(self.target_pid) {
            return Err(EngineError::ForegroundChanged);
        }
        Ok(())
    }

    pub(crate) fn finish(mut self) -> ForegroundLeaseResult {
        let (restored, restore_method, key_window_restored, space_restored) = self.restore();
        self.finished = true;
        ForegroundLeaseResult {
            target_pid: self.target_pid,
            previous_pid: self.previous_pid,
            activated: self.activated,
            activation_method: self.activation_method.clone(),
            restored,
            restore_method,
            previous_window_captured: self.previous_window.is_some()
                || self.previous_space.is_some(),
            key_window_restored,
            space_restored,
        }
    }

    fn restore(&self) -> (bool, String, Option<bool>, Option<bool>) {
        let owns_focus = || {
            let current = focus::frontmost_pid();
            (current == Some(self.target_pid) || current == self.previous_pid)
                && self
                    .restore_intervention
                    .as_ref()
                    .is_none_or(|(monitor, status)| monitor.validate(status).is_ok())
        };
        if !owns_focus() {
            self.focus_guard.disallow(self.target_pid);
            return (
                false,
                "user_focus_changed".into(),
                None,
                self.previous_space.as_ref().map(|_| false),
            );
        }
        let previous_space = self.previous_space.as_ref().and_then(|baseline| {
            if self.restore_intervention.is_some() {
                crate::native::desktop_focus_after_owned_input(baseline, owns_focus)
            } else {
                Some(baseline.clone())
            }
        });
        if self.previous_space.is_some() && previous_space.is_none() {
            self.focus_guard.disallow(self.target_pid);
            return (false, "user_input_during_restore".into(), None, Some(false));
        }
        self.focus_guard.disallow(self.target_pid);
        let (restored, method) = match self.previous_pid {
            Some(previous) if focus::frontmost_pid() == Some(previous) => {
                (true, "already_restored".to_string())
            }
            Some(previous) => focus::activate_pid(previous),
            None => (true, "no_previous_app".to_string()),
        };
        if let Some(baseline) = previous_space {
            let exact = restored && crate::native::desktop_restore_focus_baseline(&baseline);
            return (restored, method, Some(exact), Some(exact));
        }
        let key_window_restored = self
            .previous_window
            .as_ref()
            .map(|window| restored && restore_key_window(self.previous_pid, window));
        (restored, method, key_window_restored, None)
    }
}

impl Drop for ForegroundLease {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.restore();
        }
    }
}

fn focused_window(pid: i32) -> Option<AXUIElement> {
    let root = AXUIElement::application(pid);
    let _ = root.set_messaging_timeout(1.0);
    root.focused_window().or_else(|_| root.main_window()).ok()
}

fn restore_key_window(pid: Option<i32>, window: &AXUIElement) -> bool {
    let Some(pid) = pid else {
        return false;
    };
    let _ = window.set_main(true);
    let _ = window.perform_action(&CFString::from_static_string("AXRaise"));
    let root = AXUIElement::application(pid);
    let _ = root.set_frontmost(true);
    std::thread::sleep(Duration::from_millis(100));
    let Ok(focused) = root.focused_window() else {
        return false;
    };
    // SAFETY: both retained AXUIElements remain alive through this identity comparison.
    unsafe { CFEqual(focused.as_CFTypeRef(), window.as_CFTypeRef()) != 0 }
}

fn validated(mut policy: StoredPolicy) -> StoredPolicy {
    if !(5..=3_600).contains(&policy.idle_seconds) {
        policy.idle_seconds = 30;
    }
    policy
}

fn persist(path: &PathBuf, policy: StoredPolicy) -> Result<(), std::io::Error> {
    let parent = path.parent().ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "policy path has no parent",
        )
    })?;
    fs::create_dir_all(parent)?;
    // SAFETY: geteuid reads process metadata and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    let metadata = fs::symlink_metadata(parent)?;
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "policy directory must be owner-only",
        ));
    }
    let temporary = path.with_extension("tmp");
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(&temporary)?;
    serde_json::to_writer(&mut file, &policy)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    fs::rename(temporary, path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(())
}

fn input_idle_seconds() -> f64 {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
    }
    // SAFETY: read-only query for the age of any HID-system input event.
    let value = unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) };
    if value.is_finite() && value >= 0.0 {
        value
    } else {
        0.0
    }
}
