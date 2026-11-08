use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::ptr;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};

use core_foundation_sys::base::{Boolean, CFRelease, CFTypeRef};
use core_foundation_sys::mach_port::{
    CFMachPortCreateRunLoopSource, CFMachPortInvalidate, CFMachPortRef,
};
use core_foundation_sys::runloop::{
    CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRemoveSource, CFRunLoopRunInMode,
    kCFRunLoopDefaultMode,
};
use core_graphics::sys::CGEventRef;
use core_graphics::geometry::CGPoint;
use uuid::Uuid;

use super::{EngineError, InterventionStatus};

const QUIET_TIME: Duration = Duration::from_millis(750);
const MAX_TARGETS: usize = 64;
const EVENT_SOURCE_UNIX_PROCESS_ID: u32 = 41;
const TAP_DISABLED_BY_TIMEOUT: u32 = 0xffff_fffe;
const TAP_DISABLED_BY_USER_INPUT: u32 = 0xffff_ffff;
const MOUSE_MOVED: u32 = 5;
const EXPECTED_POINTER_AGE: Duration = Duration::from_secs(1);

type EventTapCallback = unsafe extern "C" fn(
    proxy: *const c_void,
    event_type: u32,
    event: CGEventRef,
    user_info: *mut c_void,
) -> CGEventRef;

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventTapCreateForPid(
        pid: libc::pid_t,
        placement: u32,
        options: u32,
        events_of_interest: u64,
        callback: EventTapCallback,
        user_info: *mut c_void,
    ) -> CFMachPortRef;
    fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
}

struct TargetState {
    identity: String,
    generation: u64,
    quiet_until: Instant,
    available: bool,
    last_source: String,
    expected_pointers: VecDeque<(f64, f64, Instant)>,
}

impl TargetState {
    fn new() -> Self {
        Self {
            identity: Uuid::new_v4().to_string(),
            generation: 0,
            quiet_until: Instant::now(),
            available: false,
            last_source: "none".to_string(),
            expected_pointers: VecDeque::new(),
        }
    }

    fn token(&self) -> String {
        format!("{}:{}", self.identity, self.generation)
    }

    fn remaining_ms(&self) -> u64 {
        let millis = self.quiet_until.saturating_duration_since(Instant::now());
        u64::try_from(millis.as_millis().min(u128::from(u64::MAX))).unwrap_or(u64::MAX)
    }
}

struct CallbackContext {
    state: Arc<Mutex<TargetState>>,
    own_pid: i64,
}

struct TargetMonitor {
    state: Arc<Mutex<TargetState>>,
    stop: Arc<AtomicBool>,
}

impl Drop for TargetMonitor {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}

pub(super) struct InterventionRead {
    pid: i32,
    state: Arc<Mutex<TargetState>>,
    token: String,
    started_quiet: bool,
}

pub(super) struct InterventionMonitor {
    targets: Mutex<HashMap<i32, TargetMonitor>>,
    /// Per session and app: the generation the session's last explicit observation acknowledged,
    /// or None when that read could not acknowledge (it ran during or after user input).
    acknowledged: Mutex<HashMap<(String, i32), Option<String>>>,
}

impl InterventionMonitor {
    pub(super) fn new() -> Self {
        Self {
            targets: Mutex::new(HashMap::new()),
            acknowledged: Mutex::new(HashMap::new()),
        }
    }

    /// Record a session's explicit observation. Action successors and automatic refreshes never
    /// call this: only an explicit state read recovers a session after user intervention.
    pub(super) fn acknowledge_session(&self, session: &str, status: &InterventionStatus) {
        if status.pid <= 0 {
            return;
        }
        let mut acknowledged = self
            .acknowledged
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if acknowledged.len() >= MAX_TARGETS * 16
            && !acknowledged.contains_key(&(session.to_owned(), status.pid))
        {
            // Bounded map. Evict an acknowledged entry first: a pending (unacknowledged) entry
            // is what keeps a later activation refused, so it is never dropped to make room.
            let victim = acknowledged
                .iter()
                .find(|(_, generation)| generation.is_some())
                .map(|(key, _)| key.clone());
            match victim {
                Some(key) => {
                    acknowledged.remove(&key);
                }
                None => return,
            }
        }
        let generation = (status.available && !status.requires_requery)
            .then(|| status.generation.clone());
        acknowledged.insert((session.to_owned(), status.pid), generation);
    }

    /// A session that explicitly observed this app must observe it again after user input before
    /// an observation-free action (activation) may proceed. A session that never observed it is
    /// unaffected; its action still takes the action's own intervention checks.
    pub(super) fn require_session_acknowledged(
        &self,
        session: &str,
        pid: i32,
    ) -> Result<(), EngineError> {
        let entry = self
            .acknowledged
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&(session.to_owned(), pid))
            .cloned();
        let Some(acknowledged) = entry else {
            return Ok(());
        };
        let targets = self
            .targets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(target) = targets.get(&pid) else {
            return Err(EngineError::UserInterventionRequiresObservation);
        };
        let state = target
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let remaining = state.remaining_ms();
        if remaining > 0 {
            return Err(EngineError::UserInteractionActive(remaining));
        }
        if acknowledged.as_deref() != Some(state.token().as_str()) {
            return Err(EngineError::UserInterventionRequiresObservation);
        }
        Ok(())
    }

    /// The apps this session holds intervention acknowledgement for (feedback evidence).
    pub(super) fn session_monitors(&self, session: &str) -> Vec<serde_json::Value> {
        let acknowledged = self
            .acknowledged
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut rows = acknowledged
            .iter()
            .filter(|((owner, _), _)| owner == session)
            .map(|((_, pid), generation)| {
                serde_json::json!({"pid": pid, "acknowledged": generation.is_some()})
            })
            .collect::<Vec<_>>();
        rows.sort_by_key(|row| row["pid"].as_i64());
        rows
    }

    /// End of turn or session: release every acknowledgement the session holds.
    pub(super) fn release_session(&self, session: &str) {
        self.acknowledged
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retain(|(owner, _), _| owner != session);
    }

    pub(super) fn begin(&self, pid: i32) -> InterventionRead {
        let mut targets = self
            .targets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let needs_monitor = targets.get(&pid).is_none_or(|target| {
            !target
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .available
        });
        if needs_monitor {
            targets.remove(&pid);
            while targets.len() >= MAX_TARGETS {
                let Some(oldest) = targets.keys().next().copied() else {
                    break;
                };
                targets.remove(&oldest);
            }
            targets.insert(pid, start_target(pid));
        }
        let state = targets
            .get(&pid)
            .expect("target monitor was inserted")
            .state
            .clone();
        let locked = state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let read = InterventionRead {
            pid,
            state: state.clone(),
            token: locked.token(),
            started_quiet: locked.available && locked.remaining_ms() == 0,
        };
        drop(locked);
        read
    }

    pub(super) fn finish(
        &self,
        read: InterventionRead,
        acknowledge: bool,
    ) -> InterventionStatus {
        let state = read
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let token = state.token();
        let acknowledged = acknowledge
            && read.started_quiet
            && state.available
            && state.remaining_ms() == 0
            && token == read.token;
        InterventionStatus {
            pid: read.pid,
            available: state.available,
            generation: token,
            requires_requery: !acknowledged,
            quiet_remaining_ms: state.remaining_ms(),
            last_source: state.last_source.clone(),
        }
    }

    pub(super) fn validate(&self, expected: &InterventionStatus) -> Result<(), EngineError> {
        let targets = self
            .targets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let target = targets
            .get(&expected.pid)
            .ok_or(EngineError::InterventionMonitorUnavailable)?;
        let state = target
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.available {
            return Err(EngineError::InterventionMonitorUnavailable);
        }
        let remaining = state.remaining_ms();
        if remaining > 0 {
            return Err(EngineError::UserInteractionActive(remaining));
        }
        if expected.requires_requery || expected.generation != state.token() {
            return Err(EngineError::UserInterventionRequiresObservation);
        }
        Ok(())
    }

    pub(super) fn expect_pointer(&self, pid: i32, x: f64, y: f64) {
        let targets = self
            .targets
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(target) = targets.get(&pid) else {
            return;
        };
        let mut state = target
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        state
            .expected_pointers
            .retain(|(_, _, at)| now.saturating_duration_since(*at) <= EXPECTED_POINTER_AGE);
        while state.expected_pointers.len() >= 4 {
            state.expected_pointers.pop_front();
        }
        state.expected_pointers.push_back((x, y, now));
    }
}

fn start_target(pid: i32) -> TargetMonitor {
    let state = Arc::new(Mutex::new(TargetState::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let thread_state = state.clone();
    let thread_stop = stop.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let spawned = std::thread::Builder::new()
        .name(format!("mcu-input-monitor-{pid}"))
        .spawn(move || run_target(pid, thread_state, thread_stop, ready_tx));
    if spawned.is_ok() {
        let _ = ready_rx.recv_timeout(Duration::from_secs(2));
    }
    TargetMonitor { state, stop }
}

fn run_target(
    pid: i32,
    state: Arc<Mutex<TargetState>>,
    stop: Arc<AtomicBool>,
    ready: mpsc::SyncSender<()>,
) {
    let context = Box::new(CallbackContext {
        state: state.clone(),
        own_pid: i64::from(std::process::id()),
    });
    let context_ptr = (&raw const *context).cast_mut().cast::<c_void>();
    let mask = event_mask();
    // SAFETY: callback context stays boxed until the run-loop source is removed and tap invalidated.
    let tap = unsafe {
        CGEventTapCreateForPid(pid, 0, 0, mask, event_callback, context_ptr)
    };
    if tap.is_null() {
        let _ = ready.send(());
        return;
    }
    // SAFETY: tap is a live create-rule CFMachPort and null allocator selects the default.
    let source = unsafe { CFMachPortCreateRunLoopSource(ptr::null(), tap, 0) };
    if source.is_null() {
        // SAFETY: tap is a live create-rule object owned by this thread.
        unsafe {
            CFMachPortInvalidate(tap);
            CFRelease(tap.cast::<c_void>() as CFTypeRef);
        }
        let _ = ready.send(());
        return;
    }
    // SAFETY: current run loop, source and mode are valid for this thread's lifetime.
    let run_loop = unsafe { CFRunLoopGetCurrent() };
    unsafe { CFRunLoopAddSource(run_loop, source, kCFRunLoopDefaultMode) };
    state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .available = true;
    let _ = ready.send(());
    while !stop.load(Ordering::Acquire) {
        // SAFETY: source remains installed; a bounded slice keeps shutdown latency below 50 ms.
        unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.05, 0 as Boolean) };
    }
    state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .available = false;
    // SAFETY: no callback can run after removal and invalidation; both objects are create-rule.
    unsafe {
        CFRunLoopRemoveSource(run_loop, source, kCFRunLoopDefaultMode);
        CFMachPortInvalidate(tap);
        CFRelease(source.cast::<c_void>() as CFTypeRef);
        CFRelease(tap.cast::<c_void>() as CFTypeRef);
    }
}

unsafe extern "C" fn event_callback(
    _proxy: *const c_void,
    event_type: u32,
    event: CGEventRef,
    user_info: *mut c_void,
) -> CGEventRef {
    if user_info.is_null() || event.is_null() {
        return event;
    }
    // SAFETY: run_target owns the boxed context until the tap is removed and invalidated.
    let context = unsafe { &*user_info.cast::<CallbackContext>() };
    let disabled = matches!(
        event_type,
        TAP_DISABLED_BY_TIMEOUT | TAP_DISABLED_BY_USER_INPUT
    );
    // SAFETY: CoreGraphics supplied a live event for the duration of this callback.
    let source_pid = unsafe { CGEventGetIntegerValueField(event, EVENT_SOURCE_UNIX_PROCESS_ID) };
    if !disabled && source_pid == context.own_pid {
        return event;
    }
    let mut state = context
        .state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if !disabled && event_type == MOUSE_MOVED {
        let now = Instant::now();
        state
            .expected_pointers
            .retain(|(_, _, at)| now.saturating_duration_since(*at) <= EXPECTED_POINTER_AGE);
        // SAFETY: CoreGraphics supplied a live event for this callback.
        let point = unsafe { CGEventGetLocation(event) };
        if state.expected_pointers.iter().any(|(x, y, _)| {
            (point.x - *x).abs() <= 1.0 && (point.y - *y).abs() <= 1.0
        }) {
            return event;
        }
    }
    state.generation = state.generation.wrapping_add(1);
    state.quiet_until = Instant::now() + QUIET_TIME;
    state.last_source = if disabled {
        state.available = false;
        "monitor_gap".to_string()
    } else if source_pid == 0 {
        "hardware_or_system".to_string()
    } else {
        "external_process".to_string()
    };
    event
}

fn event_mask() -> u64 {
    // left/right/other down/up/drag, moved, scroll, key down/up and flags changed.
    [1_u32, 2, 3, 4, 5, 6, 7, 10, 11, 12, 22, 25, 26, 27]
        .into_iter()
        .fold(0_u64, |mask, event_type| mask | (1_u64 << event_type))
}
