//! Stored operator policy and live HID idle checks shared by desktop and foreground leases.
use crate::EngineError;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::Mutex;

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

pub(crate) fn input_idle_seconds() -> f64 {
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
