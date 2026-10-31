//! Real cross-process action ownership. Never trusts a PID without the recorded birth time.
use crate::{EngineError, RequestControl, health};
use std::{
    fs::{File, OpenOptions},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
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
pub(crate) struct LockHealth {
    request: Option<Arc<health::ActiveRequest>>,
}
impl LockHealth {
    pub(crate) fn acquired(file: &File, control: &RequestControl) -> Self {
        let request = health::lock_request(control);
        if let Some(request) = &request {
            request.hold();
        }
        let (method, client) = request.as_ref().map_or(
            ("native_action", control.activity_client().unwrap_or("")),
            |request| request.lock_labels(),
        );
        let now = uptime_ms();
        let row = serde_json::json!({"pid":std::process::id(),"start":health::process_start(std::process::id() as i32).unwrap_or(0),"since":now,"deadline":now.saturating_add(control.remaining().unwrap_or(Duration::from_secs(60)).as_millis().min(u128::from(u64::MAX)) as u64),"method":method,"client":client});
        if let Ok(bytes) = serde_json::to_vec(&row) {
            unsafe {
                libc::ftruncate(file.as_raw_fd(), 0);
                libc::pwrite(file.as_raw_fd(), bytes.as_ptr().cast(), bytes.len(), 0);
            }
        }
        Self { request }
    }
    pub(crate) fn clear(&mut self, file: &File) {
        unsafe {
            libc::ftruncate(file.as_raw_fd(), 0);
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
    let mut buffer = [0_u8; 2048];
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
    if pid <= 0 || health::process_start(pid)? != row["start"].as_u64()? {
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
#[cfg(target_os = "macos")]
fn verified_worker(pid: i32, start: u64) -> bool {
    if pid <= 0 || pid == std::process::id() as i32 || health::process_start(pid) != Some(start) {
        return false;
    }
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    if unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            std::mem::size_of::<libc::proc_bsdinfo>() as i32,
        )
    } != std::mem::size_of::<libc::proc_bsdinfo>() as i32
    {
        return false;
    }
    if unsafe { info.assume_init() }.pbi_uid != unsafe { libc::getuid() } {
        return false;
    }
    let mut buffer = [0_i8; 4096];
    if unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) } <= 0 {
        return false;
    }
    let executable = unsafe { std::ffi::CStr::from_ptr(buffer.as_ptr()) }.to_string_lossy();
    let Some(name) = std::path::Path::new(executable.as_ref())
        .file_name()
        .and_then(|name| name.to_str())
    else {
        return false;
    };
    matches!(name, "mcu-app" | "macos-computer-use-worker")
}
#[cfg(not(target_os = "macos"))]
fn verified_worker(_pid: i32, _start: u64) -> bool {
    false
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
    if !verified_worker(pid, start) {
        return Ok(false);
    }
    for signal in [libc::SIGTERM, libc::SIGKILL] {
        control.check_before_dispatch()?;
        if !verified_worker(pid, start) {
            break;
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
