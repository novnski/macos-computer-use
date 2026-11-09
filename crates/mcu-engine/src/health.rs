//! Actual app request/lock ownership. Health never waits for native input or the main queue.
use crate::{EngineError, RequestControl};
use futures::channel::mpsc;
use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    collections::{HashMap, VecDeque},
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use uuid::Uuid;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum Diagnostic {
    CaptureArtifacts {
        command: crate::CaptureArtifactDiagnostic,
    },
    Nonfinite {},
    ObjcRaise {},
    MainQueueStall {
        #[serde(rename = "durationMs")]
        duration_ms: u64,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum DiagnosticReply {
    CaptureArtifacts(crate::CaptureArtifactStatus),
    Nonfinite {
        value: Option<f64>,
        values: Vec<Option<f64>>,
        #[serde(
            default,
            rename = "nonFiniteNumbers",
            skip_serializing_if = "Option::is_none"
        )]
        non_finite_numbers: Option<u64>,
    },
    Completed {
        status: String,
        #[serde(rename = "elapsedMs")]
        elapsed_ms: u64,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerHealth {
    pub pid: u32,
    pub process_start: u64,
    pub instance_id: String,
    pub build_id: String,
    #[serde(default)]
    pub capture_artifact_v1: bool,
    #[serde(default)]
    pub capture_artifact_discard_v1: bool,
    /// Negotiated support for projection after full observation retention.
    #[serde(default)]
    pub native_search_projection: bool,
    pub main_queue_heartbeat_age_ms: Option<u64>,
    pub active_requests: Vec<ActiveRequestStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_holder: Option<serde_json::Value>,
    pub action_lock_path: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRequestStatus {
    pub id: String,
    pub method: String,
    pub client: String,
    pub elapsed_ms: u64,
    pub remaining_ms: u64,
    pub overdue_ms: u64,
    pub holds_action_lock: bool,
    pub main_queue_stall_running: bool,
}
struct RequestRecord {
    id: Uuid,
    method: String,
    client: String,
    started: Instant,
    deadline: Instant,
    held: AtomicUsize,
    main_queue_running: AtomicBool,
}
struct Inner {
    requests: HashMap<Uuid, Arc<RequestRecord>>,
    jobs: VecDeque<MainQueueJob>,
    listeners: Vec<mpsc::UnboundedSender<()>>,
    heartbeat: Option<Instant>,
    heartbeat_pending: bool,
    wake_pending: bool,
    ready: bool,
}
pub(crate) struct HealthState {
    inner: Mutex<Inner>,
    watching: AtomicBool,
    diagnostics: bool,
    private_engine_host_socket: Option<std::path::PathBuf>,
    engine_host_capture_ready: AtomicBool,
    instance: Uuid,
    process_start: u64,
    endpoint: Mutex<Option<crate::action_lock_identity::HealthEndpoint>>,
    build_id: String,
}
pub(crate) struct ActiveRequest {
    record: Arc<RequestRecord>,
    state: Weak<HealthState>,
}
impl Drop for ActiveRequest {
    fn drop(&mut self) {
        if let Some(state) = self.state.upgrade() {
            state
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .requests
                .remove(&self.record.id);
        }
    }
}
thread_local! {static CURRENT:RefCell<Option<Arc<ActiveRequest>>>=const{RefCell::new(None)};}
pub(crate) struct RequestScope(Option<Arc<ActiveRequest>>);
impl RequestScope {
    pub(crate) fn enter(request: Arc<ActiveRequest>) -> Self {
        Self(CURRENT.with(|current| current.replace(Some(request))))
    }
}
impl Drop for RequestScope {
    fn drop(&mut self) {
        CURRENT.with(|current| {
            current.replace(self.0.take());
        });
    }
}
static APP_HEALTH: OnceLock<Mutex<Weak<HealthState>>> = OnceLock::new();

impl HealthState {
    pub(crate) fn new() -> Arc<Self> {
        let private_engine = crate::private_engine_configuration().ok().flatten();
        Arc::new(Self {
            inner: Mutex::new(Inner {
                requests: HashMap::new(),
                jobs: VecDeque::new(),
                listeners: Vec::new(),
                heartbeat: None,
                heartbeat_pending: false,
                wake_pending: false,
                ready: false,
            }),
            watching: AtomicBool::new(false),
            diagnostics: private_engine.is_some(),
            private_engine_host_socket: private_engine
                .filter(|configuration| configuration.mode == crate::PrivateEngineMode::EngineHost)
                .map(|configuration| configuration.socket),
            engine_host_capture_ready: AtomicBool::new(false),
            instance: Uuid::new_v4(),
            process_start: process_start(std::process::id() as i32).unwrap_or(0),
            endpoint: Mutex::new(None),
            build_id: build_id(),
        })
    }
    pub(crate) fn begin(
        self: &Arc<Self>,
        method: &str,
        control: &RequestControl,
    ) -> Arc<ActiveRequest> {
        let now = Instant::now();
        let id = Uuid::new_v4();
        let record = Arc::new(RequestRecord {
            id,
            method: method.to_string(),
            client: control.activity_client().unwrap_or("").to_string(),
            started: control.received_at.unwrap_or(now),
            deadline: control.deadline.unwrap_or(now + Duration::from_secs(60)),
            held: AtomicUsize::new(0),
            main_queue_running: AtomicBool::new(false),
        });
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .requests
            .insert(id, record.clone());
        self.ensure_watchdog();
        Arc::new(ActiveRequest {
            record,
            state: Arc::downgrade(self),
        })
    }
    pub(crate) fn snapshot(&self) -> WorkerHealth {
        let now = Instant::now();
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let active_requests = inner
            .requests
            .values()
            .map(|record| ActiveRequestStatus {
                id: record.id.to_string(),
                method: record.method.clone(),
                client: record.client.clone(),
                elapsed_ms: millis(now.saturating_duration_since(record.started)),
                remaining_ms: millis(record.deadline.saturating_duration_since(now)),
                overdue_ms: millis(now.saturating_duration_since(record.deadline)),
                holds_action_lock: record.held.load(Ordering::Acquire) > 0,
                main_queue_stall_running: record.main_queue_running.load(Ordering::Acquire),
            })
            .collect();
        let capture_artifacts = crate::capture_artifact_runtime::PRODUCTION_ENABLED
            || self.capture_artifact_diagnostic_ready(inner.ready);
        WorkerHealth {
            pid: std::process::id(),
            process_start: self.process_start,
            instance_id: self.instance.to_string(),
            build_id: self.build_id.clone(),
            capture_artifact_v1: capture_artifacts,
            capture_artifact_discard_v1: capture_artifacts,
            native_search_projection: true,
            main_queue_heartbeat_age_ms: inner
                .heartbeat
                .map(|heartbeat| millis(now.saturating_duration_since(heartbeat))),
            active_requests,
            action_holder: crate::action_lock_health::holder_details(),
            action_lock_path: crate::action_lock_health::path()
                .to_string_lossy()
                .into_owned(),
        }
    }
    fn wake(inner: &mut Inner) {
        if inner.wake_pending {
            return;
        }
        inner.wake_pending = true;
        inner
            .listeners
            .retain_mut(|listener| listener.unbounded_send(()).is_ok());
    }
    fn ensure_watchdog(self: &Arc<Self>) {
        if !self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ready
        {
            return;
        }
        if self
            .watching
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let weak = Arc::downgrade(self);
        if std::thread::Builder::new()
            .name("mcu-app-watchdog".into())
            .spawn(move || watchdog(weak))
            .is_err()
        {
            self.watching.store(false, Ordering::Release);
        }
    }
    fn capture_artifact_diagnostic_ready(&self, app_ready: bool) -> bool {
        self.diagnostics && (app_ready || self.engine_host_capture_ready.load(Ordering::Acquire))
    }
    pub(crate) fn capture_artifact_diagnostics_allowed(&self) -> bool {
        let app_ready = self
            .inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .ready;
        self.capture_artifact_diagnostic_ready(app_ready)
    }
    pub(crate) fn require_capture_artifact_diagnostic(&self) -> Result<(), EngineError> {
        if self.capture_artifact_diagnostics_allowed() {
            Ok(())
        } else {
            Err(EngineError::Remote {
                code: "diagnostic_not_allowed".into(),
                message: "Capture artifact diagnostics require a validated private VM app or bound private engine host".into(),
                outcome: mcu_protocol::Outcome::Refused,
            })
        }
    }
    pub(crate) fn require_diagnostic(&self) -> Result<(), EngineError> {
        if self.diagnostics
            && self
                .inner
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .ready
        {
            Ok(())
        } else {
            Err(EngineError::Remote {
                code: "diagnostic_not_allowed".into(),
                message:
                    "Fault diagnostics require an immutable validated private VM engine launch"
                        .into(),
                outcome: mcu_protocol::Outcome::Refused,
            })
        }
    }
}
fn millis(value: Duration) -> u64 {
    value.as_millis().min(u128::from(u64::MAX)) as u64
}
#[cfg(target_os = "macos")]
pub(crate) fn process_start(pid: i32) -> Option<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let size = std::mem::size_of::<libc::proc_bsdinfo>();
    let read = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size as i32,
        )
    };
    if read as usize != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some(
        info.pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec),
    )
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn process_start(_pid: i32) -> Option<u64> {
    None
}
fn on_main() -> bool {
    #[cfg(target_os = "macos")]
    {
        unsafe { libc::pthread_main_np() != 0 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}
include!("health_jobs.inc.rs");

pub(crate) fn lock_request(control: &RequestControl) -> Option<Arc<ActiveRequest>> {
    CURRENT
        .with(|current| current.borrow().clone())
        .or_else(|| {
            APP_HEALTH
                .get()
                .and_then(|slot| slot.lock().ok()?.upgrade())
                .map(|state| state.begin("background_action", control))
        })
}
impl ActiveRequest {
    pub(crate) fn hold(&self) {
        self.record.held.fetch_add(1, Ordering::AcqRel);
    }
    pub(crate) fn release(&self) {
        self.record.held.fetch_sub(1, Ordering::AcqRel);
    }
    pub(crate) fn lock_labels(&self) -> (&str, &str) {
        (&self.record.method, &self.record.client)
    }
}

fn build_id() -> String {
    #[cfg(target_os = "macos")]
    {
        use core_foundation::{
            base::{CFType, TCFType},
            string::CFString,
        };
        let bundle = unsafe { core_foundation_sys::bundle::CFBundleGetMainBundle() };
        if !bundle.is_null() {
            let key = CFString::new("MacOSComputerUseBuildID");
            let raw = unsafe {
                core_foundation_sys::bundle::CFBundleGetValueForInfoDictionaryKey(
                    bundle,
                    key.as_concrete_TypeRef(),
                )
            };
            if !raw.is_null() {
                let value = unsafe { CFType::wrap_under_get_rule(raw) };
                if let Some(value) = value.downcast::<CFString>() {
                    return value.to_string();
                }
            }
        }
    }
    option_env!("MCU_BUILD_ID")
        .unwrap_or(env!("CARGO_PKG_VERSION"))
        .to_string()
}

impl HealthState {
    pub(crate) fn bind_endpoint(&self, path: &std::path::Path) -> Result<(), EngineError> {
        let endpoint = crate::action_lock_identity::HealthEndpoint::capture(path)?;
        *self
            .endpoint
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(endpoint);
        // Only the immutable, validated private host's own verified socket may
        // enable its data-only C2 path. This does not acknowledge GPUI readiness.
        self.engine_host_capture_ready.store(
            self.private_engine_host_socket.as_deref() == Some(path),
            Ordering::Release,
        );
        Ok(())
    }
}
impl ActiveRequest {
    pub(crate) fn owner_receipt(&self) -> Option<crate::action_lock_identity::OwnerReceipt> {
        let state = self.state.upgrade()?;
        let endpoint = state
            .endpoint
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()?;
        crate::action_lock_identity::OwnerReceipt::current(endpoint, state.instance.to_string())
    }
}
