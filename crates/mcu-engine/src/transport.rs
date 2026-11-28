use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::thread::JoinHandle;
use std::time::Duration;

use mcu_protocol::{Outcome, ProtocolError, TraceContext, write_json_line};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    EngineError, EngineRequest, EngineResponse, EngineService, LocalEngine, RequestControl,
};

pub const DEFAULT_ENGINE_FRAME_BYTES: usize = mcu_protocol::DEFAULT_MAX_FRAME_BYTES;
// Independent readers retain genuine health/cancellation admission under seventy waiting peers.
const MAX_CLIENTS: usize = 128;
static ACTIVE_WORK: AtomicUsize = AtomicUsize::new(0);
struct WorkPermit;
impl WorkPermit {
    fn acquire() -> Option<Self> {
        ACTIVE_WORK
            .try_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < 8).then_some(count + 1)
            })
            .ok()
            .map(|_| Self)
    }
}
impl Drop for WorkPermit {
    fn drop(&mut self) {
        ACTIVE_WORK.fetch_sub(1, Ordering::AcqRel);
    }
}

// CLOCK_MONOTONIC has the same epoch in every local process. Carry the deadline across the
// socket instead of restarting its remaining duration after a queued frame is accepted.
fn monotonic_nanos() -> Option<u64> {
    let mut value = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    // SAFETY: value is a live, writable timespec and CLOCK_MONOTONIC takes no other pointers.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut value) } != 0 {
        return None;
    }
    Some(
        u64::try_from(value.tv_sec)
            .ok()?
            .saturating_mul(1_000_000_000)
            .saturating_add(u64::try_from(value.tv_nsec).ok()?),
    )
}

include!("transport_types.inc.rs");
include!("transport_progress.inc.rs");
include!("transport_health.inc.rs");

#[derive(Clone)]
pub struct EngineSocketClient {
    path: PathBuf,
    timeout: Duration,
    max_frame_bytes: usize,
    owner: Arc<EngineOwnerBinding>,
}

/// Session destination reported by Health. The socket peer may be a relay.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineOwner {
    pid: i32,
    process_start: u64,
    instance_id: Uuid,
}

impl EngineOwner {
    fn from_health(health: &crate::WorkerHealth) -> Option<Self> {
        Some(Self {
            pid: i32::try_from(health.pid).ok().filter(|pid| *pid > 0)?,
            process_start: (health.process_start > 0).then_some(health.process_start)?,
            instance_id: Uuid::parse_str(&health.instance_id).ok()?,
        })
    }
}

// Bind within a required field so a legacy receiver rejects the frame instead of ignoring
// an unknown optional field. Unbound callers retain the legacy scalar representation.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
enum EngineTarget<T> {
    Bound {
        id: T,
        #[serde(rename = "expectedOwner")]
        expected_owner: EngineOwner,
    },
    Unbound(T),
}

impl<T> EngineTarget<T> {
    fn new(id: T, expected_owner: Option<EngineOwner>) -> Self {
        match expected_owner {
            Some(expected_owner) => Self::Bound { id, expected_owner },
            None => Self::Unbound(id),
        }
    }

    fn into_parts(self) -> (T, Option<EngineOwner>) {
        match self {
            Self::Bound { id, expected_owner } => (id, Some(expected_owner)),
            Self::Unbound(id) => (id, None),
        }
    }
}

#[derive(Default)]
struct EngineOwnerBinding {
    capture_artifacts: OnceLock<bool>,
    capture_artifact_output: AtomicBool,
    expected: OnceLock<EngineOwner>,
    lost: AtomicBool,
}

const ENGINE_OWNER_MISMATCH: &str = "engine_owner_mismatch";

// Cancellation frames use a separate connection, which can be refused when the host's
include!("transport_cancellation.inc.rs");

include!("transport_client.inc.rs");

fn protocol_error(error: ProtocolError) -> EngineError {
    EngineError::Transport(error.to_string())
}

pub struct EngineSocketHost {
    path: PathBuf,
    identity: FileIdentity,
    stopping: Arc<AtomicBool>,
    accept_wake: UnixStream,
    active: Arc<AtomicUsize>,
    controls: Arc<Mutex<HashMap<Uuid, RequestControl>>>,
    pending_cancels: Arc<Mutex<HashSet<Uuid>>>,
    thread: Option<JoinHandle<()>>,
    // Held for the host's lifetime; released after Drop has removed the socket.
    _endpoint_lock: fs::File,
}

impl EngineSocketHost {
    pub fn start(
        path: impl Into<PathBuf>,
        engine: LocalEngine,
        max_frame_bytes: usize,
    ) -> Result<Self, EngineError> {
        let path = path.into();
        let endpoint_lock = prepare_socket(&path)?;
        let listener =
            UnixListener::bind(&path).map_err(|error| EngineError::Transport(error.to_string()))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let identity = file_identity(&path)?;
        engine.health.bind_endpoint(&path)?;
        engine.session_socket_bound(&path);
        let owner = EngineOwner::from_health(&engine.worker_health());
        let stopping = Arc::new(AtomicBool::new(false));
        let thread_stop = stopping.clone();
        let (accept_wake, stop_reader) =
            UnixStream::pair().map_err(|error| EngineError::Transport(error.to_string()))?;
        let active = Arc::new(AtomicUsize::new(0));
        let thread_active = active.clone();
        let controls = Arc::new(Mutex::new(HashMap::new()));
        let thread_controls = controls.clone();
        let pending_cancels = Arc::new(Mutex::new(HashSet::new()));
        let thread_pending_cancels = pending_cancels.clone();
        let frame_limit = max_frame_bytes.max(256);
        let thread = std::thread::Builder::new()
            .name("mcu-engine-host".to_string())
            .spawn(move || {
                let failure = loop {
                    if thread_stop.load(Ordering::Acquire) {
                        break None;
                    }
                    match listener.accept() {
                        Ok((stream, _)) => {
                            if stream.set_nonblocking(false).is_err() {
                                continue;
                            }
                            if thread_active.fetch_add(1, Ordering::AcqRel) >= MAX_CLIENTS {
                                thread_active.fetch_sub(1, Ordering::AcqRel);
                                let _ = write_failure(
                                    stream,
                                    "engine_busy",
                                    "engine connection limit reached".to_string(),
                                    frame_limit,
                                );
                                continue;
                            }
                            let request_engine = engine.clone();
                            let request_active = thread_active.clone();
                            let request_controls = thread_controls.clone();
                            let request_pending_cancels = thread_pending_cancels.clone();
                            if std::thread::Builder::new()
                                .name("mcu-engine-request".to_string())
                                .spawn(move || {
                                    handle_connection(
                                        stream,
                                        request_engine,
                                        frame_limit,
                                        request_controls,
                                        request_pending_cancels,
                                        owner,
                                    );
                                    request_active.fetch_sub(1, Ordering::AcqRel);
                                })
                                .is_err()
                            {
                                thread_active.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            // Either a new connection or host teardown wakes the accept loop.
                            let mut fds =
                                [listener.as_raw_fd(), stop_reader.as_raw_fd()].map(|fd| {
                                    libc::pollfd {
                                        fd,
                                        events: libc::POLLIN,
                                        revents: 0,
                                    }
                                });
                            let ready = unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) };
                            if ready < 0 {
                                let error = std::io::Error::last_os_error();
                                if error.kind() != std::io::ErrorKind::Interrupted {
                                    break Some(("poll", error));
                                }
                            }
                        }
                        Err(error) => break Some(("accept", error)),
                    }
                };
                if let Some((operation, error)) = failure
                    && !thread_stop.load(Ordering::Acquire)
                {
                    engine
                        .telemetry
                        .event(mcu_telemetry::Level::Error, "engine_listener_stopped", None)
                        .label(
                            "operation",
                            mcu_telemetry::SafeLabel::from_static(operation),
                        )
                        .count(
                            "errno",
                            u64::from(error.raw_os_error().unwrap_or(0).unsigned_abs()),
                        )
                        .emit();
                }
            })
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        Ok(Self {
            path,
            identity,
            stopping,
            accept_wake,
            active,
            controls,
            pending_cancels,
            thread: Some(thread),
            _endpoint_lock: endpoint_lock,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for EngineSocketHost {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        let _ = self.accept_wake.shutdown(Shutdown::Both);
        for control in self
            .controls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
        {
            control.cancel();
        }
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
        for control in self
            .controls
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
        {
            control.cancel();
        }
        let cleanup_deadline = std::time::Instant::now() + Duration::from_secs(5);
        while self.active.load(Ordering::Acquire) > 0
            && std::time::Instant::now() < cleanup_deadline
        {
            for control in self
                .controls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .values()
            {
                control.cancel();
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        self.pending_cancels
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
        if file_identity(&self.path).ok().as_ref() == Some(&self.identity) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct FileIdentity {
    device: u64,
    inode: u64,
}

fn file_identity(path: &Path) -> Result<FileIdentity, EngineError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|error| EngineError::Transport(error.to_string()))?;
    Ok(FileIdentity {
        device: metadata.dev(),
        inode: metadata.ino(),
    })
}

fn prepare_socket(path: &Path) -> Result<fs::File, EngineError> {
    if path.as_os_str().as_encoded_bytes().len() > 100 {
        return Err(EngineError::Transport(
            "engine socket path exceeds 100 bytes".to_string(),
        ));
    }
    let parent = path.parent().ok_or_else(|| {
        EngineError::Transport("engine socket has no parent directory".to_string())
    })?;
    // SAFETY: geteuid reads process metadata and takes no pointers.
    let uid = unsafe { libc::geteuid() };
    match fs::symlink_metadata(parent) {
        Ok(metadata) => {
            if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
                return Err(EngineError::Transport(
                    "engine socket directory must be owner-only".to_string(),
                ));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir_all(parent)
                .map_err(|error| EngineError::Transport(error.to_string()))?;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
                .map_err(|error| EngineError::Transport(error.to_string()))?;
        }
        Err(error) => return Err(EngineError::Transport(error.to_string())),
    }
    // One owner per endpoint, as the worker socket (mcu-server worker_daemon.rs) and the Swift
    // daemon: a second instance (for example `open -n`) must not unlink a live engine's socket and
    // split later clients between two engines. The permanent lock file is never unlinked.
    let lock = {
        use std::os::unix::fs::OpenOptionsExt;
        let mut lock_path = path.as_os_str().to_owned();
        lock_path.push(".lock");
        fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(PathBuf::from(lock_path))
            .map_err(|error| EngineError::Transport(error.to_string()))?
    };
    let metadata = lock
        .metadata()
        .map_err(|error| EngineError::Transport(error.to_string()))?;
    if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(EngineError::Transport(
            "engine socket lock is not an owned private file".to_string(),
        ));
    }
    // SAFETY: the descriptor is open for the duration of this call.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(EngineError::Transport(
            "engine_socket_busy: another engine owns this socket".to_string(),
        ));
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() || metadata.uid() != uid {
                return Err(EngineError::Transport(
                    "refusing to replace unsafe engine socket path".to_string(),
                ));
            }
            // An owner that predates the lock still answers here; only a stale socket is replaced.
            if UnixStream::connect(path).is_ok() {
                return Err(EngineError::Transport(
                    "engine_socket_busy: an engine is already listening on this socket".to_string(),
                ));
            }
            fs::remove_file(path).map_err(|error| EngineError::Transport(error.to_string()))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(EngineError::Transport(error.to_string())),
    }
    Ok(lock)
}

include!("transport_wire.inc.rs");
