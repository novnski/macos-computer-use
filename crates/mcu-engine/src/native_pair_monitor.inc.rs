// AX change monitor for one paired read (docs/features/rust-paired-coherence.md). Counts come only
// from AXObserverAddNotification calls that succeeded and callbacks macOS delivered; the observer's
// source runs on its own run loop, so a request thread waiting on it never starves delivery.

const PAIR_MONITOR_ELEMENTS: usize = 400;
const PAIR_MONITOR_EVENTS: usize = 256;
const PAIR_REGISTRATION_BUDGET: Duration = Duration::from_millis(1500);
/// Roles whose values change by themselves (status text, progress and similar indicators).
pub(super) const PAIR_VOLATILE_ROLES: [&str; 6] = [
    "AXStaticText",
    "AXProgressIndicator",
    "AXBusyIndicator",
    "AXLevelIndicator",
    "AXValueIndicator",
    "AXRelevanceIndicator",
];
const PAIR_APP_NOTIFICATIONS: [&str; 5] = [
    "AXMainWindowChanged",
    "AXFocusedWindowChanged",
    "AXFocusedUIElementChanged",
    "AXWindowCreated",
    "AXLayoutChanged",
];
const PAIR_ELEMENT_NOTIFICATIONS: [&str; 4] = [
    "AXValueChanged",
    "AXSelectedTextChanged",
    "AXTitleChanged",
    "AXUIElementDestroyed",
];
const PAIR_WINDOW_NOTIFICATIONS: [&str; 3] =
    ["AXWindowMoved", "AXWindowResized", "AXLayoutChanged"];

struct PairMonitorShared {
    stop: AtomicBool,
    registrations: std::sync::atomic::AtomicUsize,
    generation: std::sync::atomic::AtomicU64,
    /// One entry per element and notification name: (name, role, element hash).
    events: Mutex<Vec<(String, Option<String>, u64)>>,
    dropped: AtomicBool,
    /// Observed elements still to register: (element ID, role).
    pending: Mutex<Vec<(String, Option<String>)>>,
    requested: std::sync::atomic::AtomicUsize,
    processed: std::sync::atomic::AtomicUsize,
}

/// Stops its observer thread when dropped; the observer and its registrations go with it.
pub(super) struct PairMonitor {
    shared: Arc<PairMonitorShared>,
}

impl Drop for PairMonitor {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Release);
    }
}

impl PairMonitor {
    /// Successful registrations so far.
    pub(super) fn registrations(&self) -> usize {
        self.shared.registrations.load(Ordering::Acquire)
    }
    /// Notifications delivered since the start or the last `reset`.
    pub(super) fn generation(&self) -> u64 {
        self.shared.generation.load(Ordering::Acquire)
    }
    /// A clean count for another attempt: what notified before it does not belong to it.
    pub(super) fn reset(&self) {
        let mut events = self
            .shared
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        events.clear();
        self.shared.dropped.store(false, Ordering::Release);
        self.shared.generation.store(0, Ordering::Release);
    }
    /// Every notification so far was a value change of an element with a volatile role.
    pub(super) fn only_volatile_values(&self) -> bool {
        let events = self
            .shared
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        !self.shared.dropped.load(Ordering::Acquire)
            && events.iter().all(|(name, role, _)| {
                name == "AXValueChanged"
                    && role
                        .as_deref()
                        .is_some_and(|role| PAIR_VOLATILE_ROLES.contains(&role))
            })
    }
    /// A window was created during the read: something is opening.
    pub(super) fn windows_changing(&self) -> bool {
        self.shared
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .any(|(name, _, _)| name == "AXWindowCreated")
    }
    /// Registers the observed elements not yet watched, and waits (bounded) until that is done.
    pub(super) fn watch(&self, rows: &[ObservedElement], control: &RequestControl) {
        {
            let mut pending = self
                .shared
                .pending
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            pending.extend(rows.iter().map(|row| (row.id.clone(), row.role.clone())));
        }
        let batch = self.shared.requested.fetch_add(1, Ordering::AcqRel) + 1;
        let deadline = Instant::now() + PAIR_REGISTRATION_BUDGET + Duration::from_millis(500);
        while self.shared.processed.load(Ordering::Acquire) < batch
            && Instant::now() < deadline
            && control.check_before_dispatch().is_ok()
            && !self.shared.stop.load(Ordering::Acquire)
        {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
    /// Waits until no notification arrived for `quiet`, at most `at_most` in all and at least
    /// `at_least` (apps post nothing for some changes).
    pub(super) fn wait_for_quiet(
        &self,
        quiet: Duration,
        at_most: Duration,
        at_least: Duration,
        control: &RequestControl,
    ) {
        let start = Instant::now();
        let mut last = self.generation();
        let mut since = start;
        while start.elapsed() < at_most && control.check_before_dispatch().is_ok() {
            std::thread::sleep(Duration::from_millis(25));
            let now = self.generation();
            if now != last {
                last = now;
                since = Instant::now();
            } else if since.elapsed() >= quiet && start.elapsed() >= at_least {
                return;
            }
        }
    }
}

unsafe extern "C" fn pair_ax_callback(
    _observer: accessibility_sys::AXObserverRef,
    element: accessibility_sys::AXUIElementRef,
    notification: core_foundation_sys::string::CFStringRef,
    context: *mut c_void,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if context.is_null() || notification.is_null() {
            return;
        }
        let shared = unsafe { &*context.cast::<PairMonitorShared>() };
        if shared.stop.load(Ordering::Acquire) {
            return;
        }
        shared.generation.fetch_add(1, Ordering::AcqRel);
        let name = unsafe { CFString::wrap_under_get_rule(notification) }.to_string();
        let (role, key) = if element.is_null() {
            (None, 0)
        } else {
            let key = unsafe { core_foundation_sys::base::CFHash(element.cast()) } as u64;
            let element = unsafe { AXUIElement::wrap_under_get_rule(element) };
            let _ = element.set_messaging_timeout(0.1);
            (element.role().ok().map(|role| role.to_string()), key)
        };
        let mut events = shared
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if events.iter().any(|(seen, _, hash)| *seen == name && *hash == key) {
            return;
        }
        if events.len() < PAIR_MONITOR_EVENTS {
            events.push((name, role, key));
        } else {
            shared.dropped.store(true, Ordering::Release);
        }
    }));
}

/// Adds each notification to `element`; returns how many registrations succeeded.
fn pair_register(
    observer: accessibility_sys::AXObserverRef,
    element: &AXUIElement,
    names: &[&'static str],
    context: *mut c_void,
) -> usize {
    let _ = element.set_messaging_timeout(0.1);
    let mut added = 0;
    for name in names {
        let name = CFString::from_static_string(name);
        let code = unsafe {
            accessibility_sys::AXObserverAddNotification(
                observer,
                element.as_concrete_TypeRef(),
                name.as_concrete_TypeRef(),
                context,
            )
        };
        if code == 0 {
            added += 1;
        } else if code == accessibility_sys::kAXErrorCannotComplete {
            break;
        }
    }
    added
}

/// Starts the monitor for `pid` and registers on its application element.
pub(super) fn pair_monitor(pid: i32, control: &RequestControl) -> Result<PairMonitor, EngineError> {
    control.check_before_dispatch()?;
    let shared = Arc::new(PairMonitorShared {
        stop: AtomicBool::new(false),
        registrations: std::sync::atomic::AtomicUsize::new(0),
        generation: std::sync::atomic::AtomicU64::new(0),
        events: Mutex::new(Vec::new()),
        dropped: AtomicBool::new(false),
        pending: Mutex::new(Vec::new()),
        requested: std::sync::atomic::AtomicUsize::new(0),
        processed: std::sync::atomic::AtomicUsize::new(0),
    });
    let thread_shared = shared.clone();
    let (sender, ready) = std::sync::mpsc::sync_channel(1);
    let monitor_unavailable = |stage: &str| {
        crate::perception::error(
            "observation_monitor_unavailable",
            &format!(
                "Cannot monitor accessibility changes during capture ({stage}); no paired observation was returned."
            ),
        )
    };
    let spawned = std::thread::Builder::new()
        .name("mcu-pair-monitor".into())
        .spawn(move || {
            objc2::rc::autoreleasepool(|_| {
                let mut raw = std::ptr::null_mut();
                let created =
                    unsafe { accessibility_sys::AXObserverCreate(pid, pair_ax_callback, &raw mut raw) };
                if created != 0 || raw.is_null() {
                    let _ = sender.send(Err(format!("AX {created}")));
                    return;
                }
                // Released last: releasing the observer removes its registrations.
                let retained = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
                let run_loop = unsafe { core_foundation_sys::runloop::CFRunLoopGetCurrent() };
                let source = unsafe { accessibility_sys::AXObserverGetRunLoopSource(raw) };
                unsafe {
                    core_foundation_sys::runloop::CFRunLoopAddSource(
                        run_loop,
                        source,
                        core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                    );
                }
                let context = Arc::as_ptr(&thread_shared).cast_mut().cast::<c_void>();
                let root = AXUIElement::application(pid);
                let added = pair_register(raw, &root, &PAIR_APP_NOTIFICATIONS, context);
                thread_shared
                    .registrations
                    .fetch_add(added, Ordering::AcqRel);
                let _ = sender.send(Ok(()));
                let mut watched = std::collections::HashSet::new();
                // A safety bound only; the request drops the monitor long before.
                let lifetime = Instant::now() + Duration::from_secs(60);
                while !thread_shared.stop.load(Ordering::Acquire) && Instant::now() < lifetime {
                    let requested = thread_shared.requested.load(Ordering::Acquire);
                    let batch = std::mem::take(
                        &mut *thread_shared
                            .pending
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner),
                    );
                    let until = Instant::now() + PAIR_REGISTRATION_BUDGET;
                    for (id, role) in batch {
                        if watched.len() >= PAIR_MONITOR_ELEMENTS
                            || Instant::now() >= until
                            || thread_shared.stop.load(Ordering::Acquire)
                        {
                            break;
                        }
                        if !watched.insert(id.clone()) {
                            continue;
                        }
                        let Some(element) = wait_retained_element(pid, &id) else {
                            continue;
                        };
                        let window = matches!(role.as_deref(), Some("AXWindow" | "AXSheet"));
                        let mut added =
                            pair_register(raw, &element, &PAIR_ELEMENT_NOTIFICATIONS, context);
                        if window {
                            added += pair_register(raw, &element, &PAIR_WINDOW_NOTIFICATIONS, context);
                        }
                        thread_shared
                            .registrations
                            .fetch_add(added, Ordering::AcqRel);
                    }
                    thread_shared
                        .processed
                        .fetch_max(requested, Ordering::AcqRel);
                    unsafe {
                        core_foundation_sys::runloop::CFRunLoopRunInMode(
                            core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                            0.02,
                            0,
                        );
                    }
                }
                thread_shared.stop.store(true, Ordering::Release);
                unsafe {
                    core_foundation_sys::runloop::CFRunLoopRemoveSource(
                        run_loop,
                        source,
                        core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                    );
                }
                drop(retained);
            });
        });
    if spawned.is_err() {
        return Err(monitor_unavailable("no thread"));
    }
    match ready.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(())) => Ok(PairMonitor { shared }),
        Ok(Err(stage)) => Err(monitor_unavailable(&stage)),
        Err(_) => {
            shared.stop.store(true, Ordering::Release);
            Err(monitor_unavailable("observer did not start"))
        }
    }
}
