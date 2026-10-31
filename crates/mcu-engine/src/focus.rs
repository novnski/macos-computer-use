use std::collections::{HashMap, HashSet};
use std::sync::{
    Arc, Mutex, OnceLock, Weak,
    atomic::{AtomicBool, Ordering},
};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use accessibility::{AXUIElement, AXUIElementAttributes};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use serde::{Deserialize, Serialize};

use crate::RunningApplication;

const CAUSAL_WINDOW: Duration = Duration::from_secs(3);
const USER_INPUT_WINDOW_SECONDS: f64 = 1.0;

#[repr(C)]
struct ProcessSerialNumber {
    high: u32,
    low: u32,
}

type GetFrontProcess = unsafe extern "C" fn(*mut ProcessSerialNumber) -> i32;
type GetProcessPid = unsafe extern "C" fn(*const ProcessSerialNumber, *mut i32) -> i32;
static FRONT_FUNCTIONS: OnceLock<Option<(GetFrontProcess, GetProcessPid)>> = OnceLock::new();
type GetProcessForPid = unsafe extern "C" fn(i32, *mut ProcessSerialNumber) -> i32;
type SetFrontProcess = unsafe extern "C" fn(*mut ProcessSerialNumber, u32, u32) -> i32;
static ACTIVATE_FUNCTIONS: OnceLock<Option<(GetProcessForPid, SetFrontProcess)>> = OnceLock::new();

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusGuardStatus {
    pub active: bool,
    pub targets: Vec<FocusTargetStatus>,
    pub events: Vec<FocusGuardEvent>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusTargetStatus {
    pub pid: i32,
    pub name: String,
    pub bundle_id: Option<String>,
    pub in_flight: usize,
    pub causal_remaining_ms: u64,
    pub allowed_remaining_ms: u64,
    pub sessions: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FocusGuardEvent {
    pub kind: String,
    pub target_pid: i32,
    pub previous_pid: Option<i32>,
    pub restored: Option<bool>,
    pub method: Option<String>,
    pub reason: Option<String>,
}

#[derive(Clone)]
struct PreviousApp {
    pid: i32,
}

struct Target {
    name: String,
    bundle_id: Option<String>,
    sessions: HashSet<String>,
    previous: Option<PreviousApp>,
    in_flight: usize,
    causal_until: Instant,
    allowed_until: Instant,
    front_seen: bool,
}

#[derive(Default)]
struct State {
    targets: HashMap<i32, Target>,
    events: Vec<FocusGuardEvent>,
    incident_until: Option<Instant>,
    reverts: HashMap<i32, Vec<Instant>>,
}

pub(crate) struct FocusGuard {
    state: Mutex<State>,
    stopping: AtomicBool,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl FocusGuard {
    pub(crate) fn new() -> Arc<Self> {
        let guard = Arc::new(Self {
            state: Mutex::new(State::default()),
            stopping: AtomicBool::new(false),
            thread: Mutex::new(None),
        });
        let weak = Arc::downgrade(&guard);
        let thread = std::thread::Builder::new()
            .name("mcu-focus-guard".to_string())
            .spawn(move || poll_focus(weak))
            .ok();
        *guard
            .thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = thread;
        guard
    }

    pub(crate) fn begin(
        self: &Arc<Self>,
        session_id: &str,
        app: &RunningApplication,
    ) -> FocusActionGuard {
        let previous = frontmost_pid()
            .filter(|pid| *pid > 0 && *pid != app.pid)
            .map(|pid| PreviousApp { pid });
        self.begin_with_previous(session_id, app, previous, false)
    }

    fn begin_with_previous(
        self: &Arc<Self>,
        session_id: &str,
        app: &RunningApplication,
        previous: Option<PreviousApp>,
        background_launch: bool,
    ) -> FocusActionGuard {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let target = state.targets.entry(app.pid).or_insert_with(|| Target {
            name: app.name.clone(),
            bundle_id: app.bundle_id.clone(),
            sessions: HashSet::new(),
            previous: previous.clone(),
            in_flight: 0,
            causal_until: Instant::now(),
            allowed_until: Instant::now(),
            front_seen: app.active,
        });
        target.name.clone_from(&app.name);
        target.bundle_id.clone_from(&app.bundle_id);
        target.sessions.insert(session_id.to_string());
        if previous.is_some() {
            target.previous = previous.clone();
        }
        if background_launch {
            target.previous = previous;
            target.front_seen = false;
            target.allowed_until = Instant::now();
        }
        target.in_flight = target.in_flight.saturating_add(1);
        target.causal_until = Instant::now() + CAUSAL_WINDOW;
        FocusActionGuard {
            guard: self.clone(),
            pid: app.pid,
        }
    }

    fn end(&self, pid: i32) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(target) = state.targets.get_mut(&pid) {
            target.in_flight = target.in_flight.saturating_sub(1);
            target.causal_until = Instant::now() + CAUSAL_WINDOW;
        }
    }

    pub(crate) fn allow(&self, pid: i32, duration: Duration) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(target) = state.targets.get_mut(&pid) {
            target.allowed_until = target.allowed_until.max(Instant::now() + duration);
        }
    }

    /// Enrollment after LaunchServices resolves the new PID must use the pre-launch foreground,
    /// because an app may activate before it appears in the workspace inventory.
    pub(crate) fn track_background_launch(
        self: &Arc<Self>,
        session: &str,
        app: &RunningApplication,
        previous_pid: Option<i32>,
    ) -> FocusActionGuard {
        self.begin_with_previous(
            session,
            app,
            previous_pid
                .filter(|pid| *pid > 0 && *pid != app.pid)
                .map(|pid| PreviousApp { pid }),
            true,
        )
    }

    pub(crate) fn confirm_explicit_activation(&self, pid: i32) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(target) = state.targets.get_mut(&pid) {
            target.previous = None;
            target.front_seen = true;
        }
    }

    pub(crate) fn disallow(&self, pid: i32) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(target) = state.targets.get_mut(&pid) {
            target.allowed_until = Instant::now();
        }
    }

    pub(crate) fn release_session(&self, session_id: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.targets.retain(|_, target| {
            target.sessions.remove(session_id);
            !target.sessions.is_empty()
        });
    }

    pub(crate) fn status(&self, session_id: &str) -> FocusGuardStatus {
        self.status_for(Some(session_id))
    }

    pub(crate) fn overview(&self) -> FocusGuardStatus {
        self.status_for(None)
    }

    fn status_for(&self, session_id: Option<&str>) -> FocusGuardStatus {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        let mut targets = state
            .targets
            .iter()
            .filter(|(_, target)| session_id.is_none_or(|id| target.sessions.contains(id)))
            .map(|(pid, target)| {
                let mut sessions = target.sessions.iter().cloned().collect::<Vec<_>>();
                sessions.sort();
                FocusTargetStatus {
                    pid: *pid,
                    name: target.name.clone(),
                    bundle_id: target.bundle_id.clone(),
                    in_flight: target.in_flight,
                    causal_remaining_ms: target
                        .causal_until
                        .saturating_duration_since(now)
                        .as_millis()
                        .min(u128::from(u64::MAX)) as u64,
                    allowed_remaining_ms: target
                        .allowed_until
                        .saturating_duration_since(now)
                        .as_millis()
                        .min(u128::from(u64::MAX)) as u64,
                    sessions,
                }
            })
            .collect::<Vec<_>>();
        targets.sort_by_key(|target| target.pid);
        FocusGuardStatus {
            active: !targets.is_empty(),
            targets,
            events: state.events.clone(),
        }
    }
}

impl Drop for FocusGuard {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        if let Some(thread) = self
            .thread
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            // The polling thread upgrades a Weak reference for each tick. If every external
            // engine owner disappears during that tick, dropping its temporary Arc destroys the
            // guard on this thread. A thread cannot join itself; it is already on the terminal
            // path and dropping the handle safely detaches it.
            if thread.thread().id() != std::thread::current().id() {
                let _ = thread.join();
            }
        }
    }
}

pub(crate) struct FocusActionGuard {
    guard: Arc<FocusGuard>,
    pid: i32,
}

impl Drop for FocusActionGuard {
    fn drop(&mut self) {
        self.guard.end(self.pid);
    }
}

fn poll_focus(weak: Weak<FocusGuard>) {
    loop {
        let Some(guard) = weak.upgrade() else {
            break;
        };
        if guard.stopping.load(Ordering::Acquire) {
            break;
        }
        guard.tick();
        drop(guard);
        std::thread::sleep(Duration::from_millis(20));
    }
}

impl FocusGuard {
    fn tick(&self) {
        let Some(front_pid) = frontmost_pid() else {
            return;
        };
        let now = Instant::now();
        let decision = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.incident_until.is_some_and(|deadline| now < deadline) {
                return;
            }
            for (pid, target) in &mut state.targets {
                if *pid != front_pid {
                    target.front_seen = false;
                }
            }
            let Some(target) = state.targets.get_mut(&front_pid) else {
                return;
            };
            if target.front_seen {
                return;
            }
            target.front_seen = true;
            if now < target.allowed_until {
                let event = FocusGuardEvent {
                    kind: "target_activated".to_string(),
                    target_pid: front_pid,
                    previous_pid: target.previous.as_ref().map(|app| app.pid),
                    restored: None,
                    method: None,
                    reason: Some("foreground_lease".to_string()),
                };
                push_event(&mut state, event);
                return;
            }
            let causal = target.in_flight > 0 || now < target.causal_until;
            let previous = target.previous.clone();
            if !causal || user_input_recent() {
                let event = FocusGuardEvent {
                    kind: "target_activated_by_user".to_string(),
                    target_pid: front_pid,
                    previous_pid: previous.as_ref().map(|app| app.pid),
                    restored: None,
                    method: None,
                    reason: Some(if causal {
                        "recent_user_input".to_string()
                    } else {
                        "no_agent_action_in_window".to_string()
                    }),
                };
                target.previous = None;
                push_event(&mut state, event);
                return;
            }
            let Some(previous) = previous else {
                return;
            };
            let recent = state
                .reverts
                .entry(front_pid)
                .or_default()
                .iter()
                .copied()
                .filter(|at| now.saturating_duration_since(*at) < Duration::from_secs(10))
                .collect::<Vec<_>>();
            if recent.len() >= 3 {
                state.reverts.insert(front_pid, recent);
                push_event(
                    &mut state,
                    FocusGuardEvent {
                        kind: "target_activation_loop".to_string(),
                        target_pid: front_pid,
                        previous_pid: Some(previous.pid),
                        restored: Some(false),
                        method: None,
                        reason: Some("three_restores_in_ten_seconds".to_string()),
                    },
                );
                return;
            }
            state
                .reverts
                .insert(front_pid, recent.into_iter().chain([now]).collect());
            state.incident_until = Some(now + Duration::from_millis(500));
            Some((front_pid, previous))
        };
        let Some((target_pid, previous)) = decision else {
            return;
        };
        let (restored, method) = activate_pid(previous.pid);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if restored && let Some(target) = state.targets.get_mut(&target_pid) {
            // The restore itself proves the target left the foreground. Record that transition
            // here rather than requiring another polling tick to witness it: a target that
            // immediately activates again must still be handled and counted toward loop bounds.
            target.front_seen = false;
        }
        push_event(
            &mut state,
            FocusGuardEvent {
                kind: "target_self_activated".to_string(),
                target_pid,
                previous_pid: Some(previous.pid),
                restored: Some(restored),
                method: Some(method),
                reason: None,
            },
        );
        state.incident_until = None;
    }
}

fn push_event(state: &mut State, event: FocusGuardEvent) {
    state.events.push(event);
    if state.events.len() > 50 {
        state.events.drain(..state.events.len() - 50);
    }
}

fn user_input_recent() -> bool {
    [1_u32, 3, 12, 22, 25, 29, 30, 31, 32]
        .into_iter()
        .any(|event_type| {
            // SAFETY: this is a read-only CoreGraphics HID event-age query.
            (unsafe { CGEventSourceSecondsSinceLastEventType(1, event_type) })
                < USER_INPUT_WINDOW_SECONDS
        })
}

pub(crate) fn activate_pid(pid: i32) -> (bool, String) {
    let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
        return (false, "previous_app_unavailable".to_string());
    };
    let mut method = "activate".to_string();
    app.activateWithOptions(NSApplicationActivationOptions::empty());
    std::thread::sleep(Duration::from_millis(150));
    if frontmost_pid() != Some(pid) {
        method = "accessibility_frontmost".to_string();
        let root = AXUIElement::application(pid);
        let _ = root.set_frontmost(true);
        std::thread::sleep(Duration::from_millis(150));
    }
    if frontmost_pid() != Some(pid) && activate_window_server(pid) {
        method = "window_server_front_process".to_string();
        std::thread::sleep(Duration::from_millis(150));
    }
    (frontmost_pid() == Some(pid), method)
}

fn activate_window_server(pid: i32) -> bool {
    let functions = ACTIVATE_FUNCTIONS.get_or_init(|| {
        // Provenance: the legacy worker's isolated FrontProcess fallback and the public yabai /
        // AeroSpace integrations use these Process Manager and SkyLight symbols on macOS.
        // SAFETY: names are static C strings and null results are rejected.
        let lookup = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"GetProcessForPID".as_ptr()) };
        // SAFETY: same as above.
        let front = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"_SLPSSetFrontProcessWithOptions".as_ptr(),
            )
        };
        if lookup.is_null() || front.is_null() {
            None
        } else {
            // SAFETY: dlsym returned the named functions and null was rejected.
            Some(unsafe {
                (
                    std::mem::transmute::<*mut std::ffi::c_void, GetProcessForPid>(lookup),
                    std::mem::transmute::<*mut std::ffi::c_void, SetFrontProcess>(front),
                )
            })
        }
    });
    let Some((lookup, set_front)) = functions else {
        return false;
    };
    let mut serial = ProcessSerialNumber { high: 0, low: 0 };
    // SAFETY: serial is valid writable storage; the returned PSN is passed directly to SkyLight.
    (unsafe { lookup(pid, &raw mut serial) }) == 0
        // SAFETY: set_front receives the PSN initialized above and documented option values.
        && (unsafe { set_front(&raw mut serial, 0, 0x200) }) == 0
}

pub(crate) fn frontmost_pid() -> Option<i32> {
    let functions = FRONT_FUNCTIONS.get_or_init(|| {
        // SAFETY: names are static C strings; successful symbols have the Process Manager/window
        // server signatures used by AppKit-era callers.
        let front = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"_SLPSGetFrontProcess".as_ptr()) };
        // SAFETY: same as above.
        let pid = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"GetProcessPID".as_ptr()) };
        if front.is_null() || pid.is_null() {
            None
        } else {
            // SAFETY: dlsym returned the named functions and null was rejected.
            Some(unsafe {
                (
                    std::mem::transmute::<*mut std::ffi::c_void, GetFrontProcess>(front),
                    std::mem::transmute::<*mut std::ffi::c_void, GetProcessPid>(pid),
                )
            })
        }
    });
    if let Some((get_front, get_pid)) = functions {
        let mut serial = ProcessSerialNumber { high: 0, low: 0 };
        let mut pid = 0_i32;
        // SAFETY: both functions receive valid writable/readable pointers for this call.
        if unsafe { get_front(&raw mut serial) } == 0
            && unsafe { get_pid(&raw const serial, &raw mut pid) } == 0
            && pid > 0
        {
            return Some(pid);
        }
    }
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|app| app.processIdentifier())
}
