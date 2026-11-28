use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use accessibility::{AXAttribute, AXUIElement, AXUIElementAttributes};
use core_foundation::{
    base::{CFEqual, CFType, TCFType},
    string::CFString,
};
use serde::{Deserialize, Serialize};

use crate::{EngineError, ForegroundLeaseResult, RunningApplication, focus::FocusGuard};

mod hid_trace;
mod restore_report;
pub(crate) use hid_trace::private_vm_diagnostics;
use hid_trace::{LeaseCounterTrace, hid_counter, input_idle_seconds, mark_lease_trace};
use restore_report::{focused_element, pointer_input_counter};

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
        // Idle time decides only "when idle"; under "never" it would read as a threshold to wait out.
        Err(EngineError::ForegroundBlocked(match status.mode {
            ForegroundMode::WhenIdle => format!(
                "{operation} is not authorized by foreground mode WhenIdle (idle {:.1}s, requires {}s)",
                status.input_idle_seconds, status.idle_seconds
            ),
            mode => format!(
                "{operation} is not authorized by foreground mode {mode:?}; only the user can change it, in the app"
            ),
        }))
    }

    /// `never` does not depend on the target, so a direct pointer request refuses it before
    /// reading the target, as contract preflight and the key lease already do. Idle-based
    /// modes stay with the lease's ordered checks, and the lease still authorizes for itself.
    pub(crate) fn refuse_never(&self, operation: &str) -> Result<(), EngineError> {
        if matches!(self.status().mode, ForegroundMode::Never) {
            self.authorize(operation)?;
        }
        Ok(())
    }
}

pub(crate) struct ForegroundLease {
    target_pid: i32,
    previous_pid: Option<i32>,
    activated: bool,
    activation_method: String,
    previous_window: Option<AXUIElement>,
    previous_key_window_id: Option<u32>,
    previous_space: Option<crate::native::DesktopSpaceBaseline>,
    restore_intervention: Option<crate::action_contract::RestoreIntervention>,
    previous_element: Option<AXUIElement>,
    pointer_before: Option<core_graphics::geometry::CGPoint>,
    pointer_input_before: u32,
    activated_at: std::time::Instant,
    operation: &'static str,
    focus_guard: Arc<FocusGuard>,
    policy: Arc<ForegroundPolicy>,
    trace: Option<Mutex<LeaseCounterTrace>>,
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
            if crate::app_activation::frontmost_pid() != Some(target.pid)
                && input_idle_seconds() < options.lease_idle_ms.unwrap_or(2_000) as f64 / 1_000.0
            {
                // A busy user has one code in the Rust worker (lease-video.md).
                return Err(EngineError::Remote {
                    code: "user_interaction_active".into(),
                    message: "The user became active after lease acquisition; nothing was sent."
                        .into(),
                    outcome: mcu_protocol::Outcome::Refused,
                });
            }
        }
        policy.authorize(operation)?;
        let trace = LeaseCounterTrace::for_verified_vm();
        mark_lease_trace(&trace, "begin");
        let was_front = crate::app_activation::frontmost_pid() == Some(target.pid);
        let previous_pid = crate::app_activation::frontmost_pid().filter(|pid| *pid != target.pid);
        let previous_space = crate::native::desktop_focus_baseline().filter(|baseline| {
            Some(crate::native::desktop_focus_baseline_pid(baseline)) == previous_pid
        });
        mark_lease_trace(&trace, "baseline");
        let previous_window = if previous_space.is_none() {
            previous_pid.and_then(focused_window)
        } else {
            None
        };
        let previous_key_window_id = previous_space
            .as_ref()
            .map(crate::native::desktop_focus_baseline_window_id)
            .or_else(|| {
                previous_window
                    .as_ref()
                    .and_then(crate::native::topology_window_id)
            });
        let restore_intervention = crate::action_contract::restore_intervention();
        if let Some((monitor, status)) = &restore_intervention {
            monitor.validate(status)?;
        }
        // Restoration evidence captured before activation: the user's focused element and the
        // pointer, plus the HID pointer counter that tells our own warps from user movement.
        let previous_element = previous_pid.and_then(focused_element);
        let pointer_before = crate::native::hardware_pointer_location().ok();
        let pointer_input_before = pointer_input_counter();
        policy.authorize(operation)?;
        focus_guard.allow(target.pid, duration.saturating_add(Duration::from_secs(3)));
        let (activated, activation_method) =
            if crate::app_activation::frontmost_pid() == Some(target.pid) {
                (true, "already_frontmost".to_string())
            } else {
                crate::app_activation::activate_pid(target.pid)
            };
        if !activated {
            if let Some(previous) = previous_pid {
                let _ = crate::app_activation::activate_pid(previous);
            }
            return Err(EngineError::ForegroundActivationFailed);
        }
        mark_lease_trace(&trace, "activated");
        Ok(Self {
            target_pid: target.pid,
            previous_pid,
            activated: !was_front,
            activation_method,
            previous_window,
            previous_key_window_id,
            previous_space,
            restore_intervention,
            previous_element,
            pointer_before,
            pointer_input_before,
            activated_at: std::time::Instant::now(),
            operation,
            focus_guard,
            policy,
            trace,
            finished: false,
        })
    }

    pub(crate) fn checkpoint(&self) -> Result<(), EngineError> {
        if let Some(trace) = &self.trace {
            trace
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .checkpoint();
        }
        self.policy.authorize(self.operation)?;
        if crate::app_activation::frontmost_pid() != Some(self.target_pid) {
            return Err(EngineError::ForegroundChanged);
        }
        Ok(())
    }

    pub(crate) fn finish(mut self) -> ForegroundLeaseResult {
        mark_lease_trace(&self.trace, "finish");
        let (restored, restore_method, key_window_restored, space_restored, reason) =
            self.restore();
        self.finished = true;
        let foreground_ms = u64::try_from(self.activated_at.elapsed().as_millis())
            .unwrap_or(u64::MAX)
            .max(1);
        let skipped = restore_method == "user_focus_changed";
        let window_restore = match (key_window_restored, &self.previous_pid) {
            (_, None) => "not_applicable",
            (Some(true), _) if restore_method == "already_restored" => "same",
            (Some(true), _) => "refocused",
            (Some(false), _) => "unconfirmed",
            (None, _) if skipped => "skipped_foreground_changed",
            (None, _) => "missing",
        }
        .to_string();
        let element_restore = self.restore_element(restored && !skipped).to_string();
        let pointer_restore = self.restore_pointer(skipped).to_string();
        ForegroundLeaseResult {
            target_pid: self.target_pid,
            previous_pid: self.previous_pid,
            activated: self.activated,
            activation_method: self.activation_method.clone(),
            restored,
            restore_method,
            previous_window_captured: self.previous_window.is_some()
                || self.previous_space.is_some(),
            previous_key_window_id: self.previous_key_window_id,
            key_window_restored,
            restore_diagnostic: self.trace.as_ref().map(|trace| {
                let trace = trace
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                format!(
                    "{reason};{}",
                    trace.summary(self.restore_intervention.is_some())
                )
            }),
            space_restored,
            window_restore,
            element_restore,
            pointer_restore,
            foreground_ms,
        }
    }

    /// macOS hands an exited target's foreground to an app of its choosing, or briefly to none, so
    /// a third app in front is the user's choice only if input arrived. With no hardware input
    /// since the baseline the lease still owes the user their app, window and Space. Without a
    /// baseline nothing proves that, so focus stays where it is.
    fn exited_target_released_focus(&self) -> bool {
        self.previous_space
            .as_ref()
            .is_some_and(crate::native::desktop_focus_input_unchanged)
            && crate::native::process_terminated(self.target_pid)
    }

    fn restore(&self) -> (bool, String, Option<bool>, Option<bool>, &'static str) {
        let frontmost_owned = || {
            let current = crate::app_activation::frontmost_pid();
            current == Some(self.target_pid)
                || current == self.previous_pid
                || self.exited_target_released_focus()
        };
        let intervention_unchanged = || {
            self.restore_intervention
                .as_ref()
                .is_none_or(|(monitor, status)| monitor.validate(status).is_ok())
        };
        let owns_focus = || frontmost_owned() && intervention_unchanged();
        // Only a user who put another app in front keeps it (lease-video.md). Input that reached
        // the target aborts the operation, but the lease still gives the user's app back; it
        // then skips the exact-Space proof, which needs uninterrupted owned input.
        if !frontmost_owned() {
            self.focus_guard.disallow(self.target_pid);
            return (
                false,
                "user_focus_changed".into(),
                None,
                self.previous_space.as_ref().map(|_| false),
                "focus_or_intervention_changed",
            );
        }
        let interrupted = !intervention_unchanged();
        let previous_space = self
            .previous_space
            .as_ref()
            .filter(|_| !interrupted)
            .and_then(|baseline| {
                if self.restore_intervention.is_some() {
                    crate::native::desktop_focus_after_owned_input(baseline, owns_focus)
                } else {
                    Some(baseline.clone())
                }
            });
        if !interrupted && self.previous_space.is_some() && previous_space.is_none() {
            self.focus_guard.disallow(self.target_pid);
            return (
                false,
                "user_input_during_restore".into(),
                None,
                Some(false),
                "owned_input_verification_failed",
            );
        }
        self.focus_guard.disallow(self.target_pid);
        let (restored, method) = match self.previous_pid {
            Some(previous) if crate::app_activation::frontmost_pid() == Some(previous) => {
                (true, "already_restored".to_string())
            }
            Some(previous) => crate::app_activation::activate_pid(previous),
            None => (true, "no_previous_app".to_string()),
        };
        if let Some(baseline) = previous_space {
            mark_lease_trace(&self.trace, "pre_gate");
            let (exact, reason) = if restored {
                crate::native::desktop_restore_focus_baseline_diagnostic(&baseline)
            } else {
                (false, "previous_app_activation_failed")
            };
            mark_lease_trace(&self.trace, "post_gate");
            return (restored, method, Some(exact), Some(exact), reason);
        }
        let key_window_restored = self
            .previous_window
            .as_ref()
            .map(|window| restored && restore_key_window(self.previous_pid, window));
        let reason = if key_window_restored == Some(false) {
            "fallback_window_unconfirmed"
        } else {
            "fallback_or_no_window"
        };
        (restored, method, key_window_restored, None, reason)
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
