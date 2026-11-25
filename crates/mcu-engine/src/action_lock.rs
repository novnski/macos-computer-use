use crate::{EngineError, RequestControl};

// The host admits eight connections. At most four may wait for input ownership,
// leaving capacity for reads/cancellation alongside the one active mutation.
#[cfg(target_os = "macos")]
static WAITING_INPUT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[cfg(target_os = "macos")]
struct WaitingInput;

#[cfg(target_os = "macos")]
impl WaitingInput {
    fn acquire() -> Result<Self, EngineError> {
        use std::sync::atomic::Ordering;
        WAITING_INPUT
            .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < 4).then_some(count + 1)
            })
            .map(|_| Self)
            .map_err(|_| EngineError::ActionBusy)
    }
}

#[cfg(target_os = "macos")]
impl Drop for WaitingInput {
    fn drop(&mut self) {
        WAITING_INPUT.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

#[cfg(target_os = "macos")]
const OWN_MAINTENANCE_WAIT: std::time::Duration = std::time::Duration::from_millis(750);

#[cfg(target_os = "macos")]
fn own_maintenance_holds() -> bool {
    // No readable holder row means the holder is between flock and writing its row, or has
    // truncated it and is about to unlock; a dead holder is still recovered once the wait ends.
    crate::action_lock_health::holder_details()
        .is_none_or(|row| row["holderIsThisWorker"] == true && row["method"] == "background_action")
}

#[cfg(target_os = "macos")]
pub struct ActionLock(std::fs::File, crate::action_lock_health::LockHealth);

#[cfg(target_os = "macos")]
impl ActionLock {
    pub fn acquire_controlled(control: &RequestControl) -> Result<Self, EngineError> {
        use std::os::{
            fd::AsRawFd,
            unix::fs::{MetadataExt, OpenOptionsExt},
        };
        // A fixed per-UID path coordinates app-owned and embedded engines even when their
        // TMPDIR environments differ. Refuse substituted links, foreign owners and non-files.
        let path = std::path::Path::new("/private/tmp")
            .join(format!("macos-computer-use-rust-action-{}.lock", unsafe {
                libc::getuid()
            }));
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|error| EngineError::ActionLockUnavailable(error.to_string()))?;
        let metadata = file
            .metadata()
            .map_err(|error| EngineError::ActionLockUnavailable(error.to_string()))?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.nlink() != 1
            || metadata.mode() & 0o077 != 0
        {
            return Err(EngineError::ActionLockUnavailable(
                "unsafe lock file".to_string(),
            ));
        }
        let started = std::time::Instant::now();
        let mut waiting = None;
        loop {
            control.check_before_dispatch()?;
            let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
            if result == 0 {
                let health = crate::action_lock_health::LockHealth::acquired(&file, control)?;
                let guard = Self(file, health);
                // Cancellation can arrive between the precheck and lock acquisition.
                control.check_before_dispatch()?;
                return Ok(guard);
            }
            let error = std::io::Error::last_os_error();
            if !matches!(error.raw_os_error(), Some(libc::EWOULDBLOCK)) {
                return Err(EngineError::ActionLockUnavailable(error.to_string()));
            }
            let mut wait = control.input_wait().saturating_sub(started.elapsed());
            // This worker's own background maintenance (agent-desk monitor/recovery) holds the
            // lock only briefly and never on a caller's behalf. Waiting for it is not a replay:
            // nothing has been sent yet. Any other holder keeps the immediate refusal.
            if wait.is_zero() && started.elapsed() < OWN_MAINTENANCE_WAIT && own_maintenance_holds()
            {
                wait = OWN_MAINTENANCE_WAIT.saturating_sub(started.elapsed());
            }
            if wait.is_zero() {
                if crate::action_lock_health::recover_abandoned(&file, control)? {
                    let health = crate::action_lock_health::LockHealth::acquired(&file, control)?;
                    return Ok(Self(file, health));
                }
                return Err(crate::action_lock_health::busy(&file));
            }
            if waiting.is_none() {
                waiting = Some(WaitingInput::acquire()?);
            }
            let pause = wait.min(std::time::Duration::from_millis(8));
            std::thread::sleep(
                control
                    .remaining()
                    .map_or(pause, |remaining| remaining.min(pause)),
            );
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for ActionLock {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        self.1.clear(&self.0);
        let _ = unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

#[cfg(not(target_os = "macos"))]
pub struct ActionLock;

#[cfg(not(target_os = "macos"))]
impl ActionLock {
    pub fn acquire_controlled(_control: &RequestControl) -> Result<Self, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
}
