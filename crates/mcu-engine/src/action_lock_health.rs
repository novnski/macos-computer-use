//! Real cross-process action ownership. Never trusts a PID without the recorded birth time.
use crate::{EngineError, RequestControl, health};
use std::{
    fs::{File, OpenOptions},
    os::unix::{
        fs::{FileExt, MetadataExt, OpenOptionsExt},
        io::AsRawFd,
    },
    sync::Arc,
    time::{Duration, Instant},
};

pub(crate) fn path() -> std::path::PathBuf {
    std::path::Path::new("/private/tmp")
        .join(format!("macos-computer-use-rust-action-{}.lock", unsafe {
            libc::getuid()
        }))
}
const EMPTY_RECORD: [u8; 4096] = [b' '; 4096];

pub(crate) struct LockHealth {
    oversized: bool,
    request: Option<Arc<health::ActiveRequest>>,
}
impl LockHealth {
    pub(crate) fn acquired(file: &File, control: &RequestControl) -> Result<Self, EngineError> {
        let mut health = Self {
            request: health::lock_request(control),
            oversized: false,
        };
        // The watchdog must see ownership even if serializing or writing the record stalls.
        // Drop balances hold on every error before the caller releases the flock.
        if let Some(request) = &health.request {
            request.hold();
        }
        let (method, client) = health.request.as_ref().map_or(
            ("native_action", control.activity_client().unwrap_or("")),
            |request| request.lock_labels(),
        );
        let now = uptime_ms();
        let owner = health
            .request
            .as_ref()
            .and_then(|request| request.owner_receipt());
        let row = serde_json::json!({"pid":std::process::id(),"start":crate::process_owner::receipt_start(std::process::id() as i32).unwrap_or(0),"since":now,"lockId":uuid::Uuid::new_v4().to_string(),"owner":owner,"deadline":now.saturating_add(control.remaining().unwrap_or(Duration::from_secs(60)).as_millis().min(u128::from(u64::MAX)) as u64),"method":method,"client":client});
        let unavailable =
            |error: std::io::Error| EngineError::ActionLockUnavailable(error.to_string());
        let bytes = serde_json::to_vec(&row)
            .map_err(|error| EngineError::ActionLockUnavailable(error.to_string()))?;
        health.oversized = bytes.len() > EMPTY_RECORD.len();
        let write_record = || -> std::io::Result<()> {
            // Existing readers accept JSON followed by whitespace. Replace the complete record in
            // one positional write, so readers cannot see a shorter owner with an older suffix.
            if health.oversized || file.metadata()?.len() > EMPTY_RECORD.len() as u64 {
                file.set_len(0)?;
            }
            let mut slot = EMPTY_RECORD;
            let record = if health.oversized {
                bytes.as_slice()
            } else {
                slot[..bytes.len()].copy_from_slice(&bytes);
                &slot
            };
            if file.write_at(record, 0)? != record.len() {
                return Err(std::io::ErrorKind::WriteZero.into());
            }
            Ok(())
        };
        if let Err(error) = write_record() {
            file.set_len(0).map_err(unavailable)?;
            return Err(unavailable(error));
        }
        Ok(health)
    }
    pub(crate) fn clear(&mut self, file: &File) {
        // A blank slot contains no holder identity. Reuse its allocated blocks on the next action.
        if self.oversized
            || !matches!(file.write_at(&EMPTY_RECORD, 0), Ok(n) if n == EMPTY_RECORD.len())
        {
            let _ = file.set_len(0);
        }
        if let Some(request) = self.request.take() {
            request.release();
        }
    }
}
impl Drop for LockHealth {
    fn drop(&mut self) {
        if let Some(request) = self.request.take() {
            request.release();
        }
    }
}
fn uptime_ms() -> u64 {
    let mut value = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut value) } != 0 {
        return 0;
    }
    u64::try_from(value.tv_sec)
        .unwrap_or(0)
        .saturating_mul(1_000)
        .saturating_add(u64::try_from(value.tv_nsec).unwrap_or(0) / 1_000_000)
}
fn holder(file: &File) -> Option<serde_json::Value> {
    let mut buffer = [0_u8; EMPTY_RECORD.len()];
    let count = unsafe {
        libc::pread(
            file.as_raw_fd(),
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            0,
        )
    };
    if count <= 0 {
        return None;
    }
    let row: serde_json::Value = serde_json::from_slice(&buffer[..count as usize]).ok()?;
    let pid = i32::try_from(row["pid"].as_u64()?).ok()?;
    if pid <= 0 || crate::process_owner::receipt_start(pid)? != row["start"].as_u64()? {
        return None;
    }
    Some(row)
}
fn details(row: &serde_json::Value) -> serde_json::Value {
    let now = uptime_ms();
    let mut result = serde_json::json!({"holderPid":row["pid"],"holderIsThisWorker":row["pid"].as_u64()==Some(u64::from(std::process::id())),"heldMs":now.saturating_sub(row["since"].as_u64().unwrap_or(now)),"method":row["method"],"client":row["client"]});
    if let Some(deadline) = row["deadline"].as_u64().filter(|deadline| now > *deadline) {
        result["overdueMs"] = serde_json::json!(now - deadline);
    }
    result
}
pub(crate) fn holder_details() -> Option<serde_json::Value> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path())
        .ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::getuid() }
        || metadata.mode() & 0o077 != 0
    {
        return None;
    }
    holder(&file).map(|row| details(&row))
}
/// Bounded wait for whoever holds input to let go while `still_waiting` holds. Reads the holder
/// row through its own descriptor and never takes the lock, so it cannot refuse an action.
pub(crate) fn wait_for_input_release(limit: Duration, still_waiting: impl Fn() -> bool) -> bool {
    let until = Instant::now() + limit;
    while holder_details().is_some() && still_waiting() {
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(8));
    }
    true
}
pub(crate) fn busy(file: &File) -> EngineError {
    match holder(file) {
        Some(row) => EngineError::Structured {
            code: "action_busy".into(),
            message: "Another native action holds input; nothing was sent".into(),
            details: details(&row),
        },
        None => EngineError::ActionBusy,
    }
}
/// A single pre-dispatch lock recovery, never an input retry. Revalidate identity before signals.
pub(crate) fn recover_abandoned(
    file: &File,
    control: &RequestControl,
) -> Result<bool, EngineError> {
    let Some(row) = holder(file) else {
        return Ok(false);
    };
    let Some(deadline) = row["deadline"].as_u64() else {
        return Ok(false);
    };
    if uptime_ms().saturating_sub(deadline) <= 10_000 {
        return Ok(false);
    }
    let Some(pid) = row["pid"].as_u64().and_then(|pid| i32::try_from(pid).ok()) else {
        return Ok(false);
    };
    let Some(start) = row["start"].as_u64() else {
        return Ok(false);
    };
    let Ok(owner) =
        serde_json::from_value::<crate::action_lock_identity::OwnerReceipt>(row["owner"].clone())
    else {
        return Ok(false);
    };
    if owner.pid != pid
        || owner.start() != start
        || !owner.verified()
        || row["lockId"].as_str().is_none()
    {
        return Ok(false);
    }
    let same_holder = || {
        holder(file).is_some_and(|current| {
            current["lockId"] == row["lockId"]
                && current["owner"] == row["owner"]
                && current["deadline"] == row["deadline"]
        })
    };
    for signal in [libc::SIGTERM, libc::SIGKILL] {
        control.check_before_dispatch()?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(true);
        }
        if !same_holder() || !owner.verified() {
            return Ok(false);
        }
        let probe = crate::transport::probe_owner_health(&owner, control);
        // A healthy timed-out worker, an invalid/partial reply, or any uncertain provenance
        // is never signalled. An overdue row alone is not evidence of an unresponsive app.
        if probe != crate::action_lock_identity::HealthProbe::Silent {
            return Ok(false);
        }
        control.check_before_dispatch()?;
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(true);
        }
        if !same_holder() || !owner.verified() {
            return Ok(false);
        }
        unsafe {
            libc::kill(pid, signal);
        }
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until {
            control.check_before_dispatch()?;
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    Ok(false)
}
