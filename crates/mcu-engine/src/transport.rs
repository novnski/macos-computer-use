use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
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
const MAX_CLIENTS: usize = 8;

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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum EngineMessage {
    Call {
        id: Uuid,
        trace: Box<TraceContext>,
        timeout_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deadline_monotonic_ns: Option<u64>,
        session_id: String,
        #[serde(default)]
        input_wait_ms: u64,
        request: Box<EngineRequest>,
    },
    Cancel {
        id: Uuid,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineFailure {
    code: String,
    message: String,
    outcome: Outcome,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineReply {
    id: Uuid,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<EngineResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<EngineFailure>,
}

impl EngineReply {
    fn success(id: Uuid, data: EngineResponse) -> Self {
        Self {
            id,
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    fn failure(id: Uuid, code: &str, message: String, outcome: Outcome) -> Self {
        Self {
            id,
            ok: false,
            data: None,
            error: Some(EngineFailure {
                code: code.to_string(),
                message,
                outcome,
            }),
        }
    }
}

#[derive(Clone)]
pub struct EngineSocketClient {
    path: PathBuf,
    timeout: Duration,
    max_frame_bytes: usize,
}

// Cancellation frames use a separate connection, which can be refused when the host's
// bounded admission slots are full. Closing this request's own socket is the independent
// cancellation path; the host watches peer EOF even if it cannot admit another connection.
struct ClientCancellationWatch {
    done: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl ClientCancellationWatch {
    fn start(stream: &UnixStream, control: &RequestControl) -> Result<Self, EngineError> {
        let stream = stream
            .try_clone()
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let control = control.clone();
        let done = Arc::new(AtomicBool::new(false));
        let thread_done = done.clone();
        let thread = std::thread::Builder::new()
            .name("mcu-engine-cancel-watch".to_string())
            .spawn(move || {
                while !thread_done.load(Ordering::Acquire) {
                    if control.cancelled.load(Ordering::Acquire) {
                        let _ = stream.shutdown(Shutdown::Both);
                        break;
                    }
                    std::thread::park_timeout(Duration::from_millis(25));
                }
            })
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        Ok(Self {
            done,
            thread: Some(thread),
        })
    }
}

impl Drop for ClientCancellationWatch {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        // Wake immediately on ordinary completion; do not add a polling interval to every run.
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
    }
}

fn peer_closed(stream: &UnixStream) -> bool {
    let mut byte = 0_u8;
    // SAFETY: byte is writable for one byte and the nonblocking peek leaves frame data intact.
    let count = unsafe {
        libc::recv(
            stream.as_raw_fd(),
            (&raw mut byte).cast(),
            1,
            libc::MSG_PEEK | libc::MSG_DONTWAIT,
        )
    };
    count == 0
        || (count < 0
            && !matches!(
                std::io::Error::last_os_error().kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
            ))
}

impl EngineSocketClient {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            timeout: Duration::from_secs(65),
            max_frame_bytes: DEFAULT_ENGINE_FRAME_BYTES,
        }
    }

    pub fn with_limits(
        path: impl Into<PathBuf>,
        timeout: Duration,
        max_frame_bytes: usize,
    ) -> Self {
        Self {
            path: path.into(),
            timeout,
            max_frame_bytes: max_frame_bytes.max(256),
        }
    }

    pub fn handle_with_id(
        &self,
        id: Uuid,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        control.check_before_dispatch()?;
        let admitted = monotonic_nanos().ok_or_else(|| {
            EngineError::Transport("monotonic engine deadline unavailable".to_string())
        })?;
        let request_timeout = control
            .remaining()
            .unwrap_or(self.timeout)
            .min(self.timeout);
        if request_timeout.is_zero() {
            return Err(EngineError::TimeoutBeforeDispatch);
        }
        let io_timeout = request_timeout.saturating_add(Duration::from_secs(2));
        let mut stream = UnixStream::connect(&self.path)
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        stream
            .set_read_timeout(Some(io_timeout))
            .and_then(|()| stream.set_write_timeout(Some(io_timeout)))
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let _cancel_watch = if matches!(
            &request,
            EngineRequest::Wait(_)
                | EngineRequest::Batch(_)
                | EngineRequest::Workflow(_)
                | EngineRequest::MenuInvoke(_)
                | EngineRequest::SystemAction(_)
        ) {
            Some(ClientCancellationWatch::start(&stream, &control)?)
        } else {
            None
        };
        control.check_before_dispatch()?;
        let delivery = match &request {
            EngineRequest::Batch(_) | EngineRequest::Workflow(_) => Some("workflow"),
            EngineRequest::MenuInvoke(_) => Some("menu command"),
            EngineRequest::SystemAction(_) => Some("system action"),
            _ => None,
        };
        let menu_invoke = matches!(&request, EngineRequest::MenuInvoke(_));
        let system_action = matches!(&request, EngineRequest::SystemAction(_));
        // Once the frame starts leaving this process, transport failure cannot prove that
        // a mutation sent no input. Connect and preflight failures above remain distinct.
        let sent_error = |message: String| {
            if let Some(delivery) = delivery {
                EngineError::Remote {
                    code: "engine_transport_failed".to_string(),
                    message: format!(
                        "{message}; {delivery} delivery is unknown; observe before deciding what to do and do not replay"
                    ),
                    outcome: Outcome::Unknown,
                }
            } else {
                EngineError::Transport(message)
            }
        };
        write_json_line(
            &mut stream,
            &EngineMessage::Call {
                id,
                trace: Box::new(trace),
                timeout_ms: request_timeout.as_millis().min(u128::from(u64::MAX)) as u64,
                deadline_monotonic_ns:
                    Some(
                        admitted.saturating_add(
                            request_timeout.as_nanos().min(u128::from(u64::MAX)) as u64,
                        ),
                    ),
                session_id: control.session_id().to_string(),
                input_wait_ms: control.input_wait().as_millis() as u64,
                request: Box::new(request),
            },
        )
        .map_err(|error| sent_error(error.to_string()))?;
        stream
            .flush()
            .map_err(|error| sent_error(error.to_string()))?;
        let frame = read_frame(&mut stream, self.max_frame_bytes)
            .map_err(|error| sent_error(error.to_string()))?;
        let reply: EngineReply =
            serde_json::from_slice(&frame).map_err(|error| sent_error(error.to_string()))?;
        if reply.id != id {
            return Err(sent_error(
                "engine reply correlation id did not match".to_string(),
            ));
        }
        match (reply.ok, reply.data, reply.error) {
            (true, Some(data), None) => {
                if (menu_invoke && !matches!(&data, EngineResponse::MenuInvoke(_)))
                    || (system_action && !matches!(&data, EngineResponse::SystemAction(_)))
                {
                    return Err(sent_error(
                        "engine response kind did not match request".into(),
                    ));
                }
                Ok(data)
            }
            (false, None, Some(error))
                if delivery.is_some() && error.code == "engine_reply_too_large" =>
            {
                Err(sent_error(error.message))
            }
            (false, None, Some(error)) => Err(EngineError::Remote {
                code: error.code,
                message: error.message,
                outcome: error.outcome,
            }),
            _ => Err(sent_error(
                "engine reply envelope was inconsistent".to_string(),
            )),
        }
    }

    pub fn cancel(&self, id: Uuid) -> Result<(), EngineError> {
        let mut stream = UnixStream::connect(&self.path)
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        write_json_line(&mut stream, &EngineMessage::Cancel { id }).map_err(protocol_error)?;
        stream
            .flush()
            .map_err(|error| EngineError::Transport(error.to_string()))
    }
}

impl EngineService for EngineSocketClient {
    fn handle_controlled(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        control: RequestControl,
    ) -> Result<EngineResponse, EngineError> {
        self.handle_with_id(Uuid::new_v4(), request, trace, control)
    }
}

fn protocol_error(error: ProtocolError) -> EngineError {
    EngineError::Transport(error.to_string())
}

pub struct EngineSocketHost {
    path: PathBuf,
    identity: FileIdentity,
    stopping: Arc<AtomicBool>,
    active: Arc<AtomicUsize>,
    controls: Arc<Mutex<HashMap<Uuid, RequestControl>>>,
    pending_cancels: Arc<Mutex<HashSet<Uuid>>>,
    thread: Option<JoinHandle<()>>,
}

impl EngineSocketHost {
    pub fn start(
        path: impl Into<PathBuf>,
        engine: LocalEngine,
        max_frame_bytes: usize,
    ) -> Result<Self, EngineError> {
        let path = path.into();
        prepare_socket(&path)?;
        let listener =
            UnixListener::bind(&path).map_err(|error| EngineError::Transport(error.to_string()))?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        listener
            .set_nonblocking(true)
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let identity = file_identity(&path)?;
        let stopping = Arc::new(AtomicBool::new(false));
        let thread_stop = stopping.clone();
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
                while !thread_stop.load(Ordering::Acquire) {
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
                                    );
                                    request_active.fetch_sub(1, Ordering::AcqRel);
                                })
                                .is_err()
                            {
                                thread_active.fetch_sub(1, Ordering::AcqRel);
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        Ok(Self {
            path,
            identity,
            stopping,
            active,
            controls,
            pending_cancels,
            thread: Some(thread),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for EngineSocketHost {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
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

fn prepare_socket(path: &Path) -> Result<(), EngineError> {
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
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if !metadata.file_type().is_socket() || metadata.uid() != uid {
                return Err(EngineError::Transport(
                    "refusing to replace unsafe engine socket path".to_string(),
                ));
            }
            fs::remove_file(path).map_err(|error| EngineError::Transport(error.to_string()))?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(EngineError::Transport(error.to_string())),
    }
    Ok(())
}

include!("transport_wire.inc.rs");
