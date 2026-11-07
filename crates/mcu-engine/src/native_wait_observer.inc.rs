use super::compatibility_wait::NativeWaitEvent;
use std::sync::{Arc, atomic::AtomicBool};

const MAX_WAIT_EVENTS: usize = 256;
static ACTIVE_WAIT_REGISTRATIONS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
pub(super) fn wait_observer_counts() -> (usize, usize) {
    (
        ACTIVE_WAIT_OBSERVERS.load(Ordering::Acquire),
        ACTIVE_WAIT_REGISTRATIONS.load(Ordering::Acquire),
    )
}
static ACTIVE_WAIT_OBSERVERS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
static ACTIVE_WAIT_WORKSPACE_OBSERVERS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
pub(super) fn wait_workspace_observer_count() -> usize {
    ACTIVE_WAIT_WORKSPACE_OBSERVERS.load(Ordering::Acquire)
}
/// Held on the observer thread for as long as its workspace tokens are registered.
struct WorkspaceObserverCount(usize);
impl WorkspaceObserverCount {
    fn raise(count: usize) -> Self {
        ACTIVE_WAIT_WORKSPACE_OBSERVERS.fetch_add(count, Ordering::AcqRel);
        Self(count)
    }
}
impl Drop for WorkspaceObserverCount {
    fn drop(&mut self) {
        ACTIVE_WAIT_WORKSPACE_OBSERVERS.fetch_sub(self.0, Ordering::AcqRel);
    }
}

struct WaitEventQueue {
    events: Mutex<std::collections::VecDeque<NativeWaitEvent>>,
    overflow: AtomicBool,
    stop: AtomicBool,
    stopped: AtomicBool,
}

struct WaitObserverContext {
    pid: i32,
    app: Option<RunningApplication>,
    queue: Arc<WaitEventQueue>,
    known: Mutex<std::collections::HashMap<String, ObservedElement>>,
}

pub(super) struct NativeWaitObserver {
    queue: Arc<WaitEventQueue>,
}

impl NativeWaitObserver {
    pub(super) fn drain(&self) -> Result<Vec<NativeWaitEvent>, EngineError> {
        if self.queue.overflow.load(Ordering::Acquire) {
            return Err(EngineError::AccessibilityRead(
                "wait_event_queue_overflow".into(),
            ));
        }
        Ok(self
            .queue
            .events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain(..)
            .collect())
    }

    pub(super) fn stop(&self) -> bool {
        self.queue.stop.store(true, Ordering::Release);
        let deadline = Instant::now() + Duration::from_millis(200);
        while !self.queue.stopped.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        self.queue.stopped.load(Ordering::Acquire)
    }
}

impl Drop for NativeWaitObserver {
    fn drop(&mut self) {
        self.queue.stop.store(true, Ordering::Release);
    }
}

fn wait_queue_event(queue: &WaitEventQueue, event: NativeWaitEvent) {
    let mut events = queue
        .events
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if events.len() >= MAX_WAIT_EVENTS {
        queue.overflow.store(true, Ordering::Release);
    } else {
        events.push_back(event);
    }
}

fn wait_retained_element(pid: i32, id: &str) -> Option<AXUIElement> {
    let store = STABLE_ELEMENT_IDS
        .get()?
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    store
        .entries
        .iter()
        .find(|(candidate, _, name)| *candidate == pid && name == id)
        .map(|(_, element, _)| element.0.clone())
}

fn wait_event_element(pid: i32, element: &AXUIElement) -> Option<ObservedElement> {
    let deadline = Instant::now() + Duration::from_millis(100);
    let mut budget = NativeAxReadBudget::successor(deadline);
    let options = ObserveOptions::bounded(AppTarget::Pid { pid }, 1, 1).passive_only();
    let mut rows = Vec::new();
    let mut truncated = false;
    let mut selected = None;
    let mut seen = HashSet::new();
    let mut cancelled = None;
    let id = stable_element_id(pid, element);
    let mut traversal = Traversal {
        pid,
        budget: &mut budget,
        options: &options,
        rows: &mut rows,
        truncated: &mut truncated,
        wanted: Some(&id),
        selected: &mut selected,
        deadline,
        seen: &mut seen,
        prior_child_counts: None,
        control: None,
        cancelled: &mut cancelled,
    };
    visit(element, 0, None, &mut traversal);
    rows.into_iter().next()
}

unsafe extern "C" fn wait_ax_callback(
    _observer: accessibility_sys::AXObserverRef,
    element: accessibility_sys::AXUIElementRef,
    notification: core_foundation_sys::string::CFStringRef,
    context: *mut c_void,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if context.is_null() || element.is_null() || notification.is_null() {
            return;
        }
        let context = unsafe { &*context.cast::<WaitObserverContext>() };
        if context.queue.stop.load(Ordering::Acquire)
            || context.queue.overflow.load(Ordering::Acquire)
        {
            return;
        }
        let Some(expected) = context.app.as_ref() else {
            return;
        };
        if ensure_target_allowed(expected).is_err() {
            return;
        }
        if !resolve_target(&AppTarget::Pid { pid: expected.pid }).is_ok_and(|current| {
            current.name == expected.name && current.bundle_id == expected.bundle_id
        }) {
            return;
        }
        let notification = unsafe { CFString::wrap_under_get_rule(notification) }.to_string();
        let mut element = unsafe { AXUIElement::wrap_under_get_rule(element) };
        if notification == "AXFocusedUIElementChanged" {
            let root = AXUIElement::application(context.pid);
            let _ = root.set_messaging_timeout(0.1);
            if let Some(focused) = root
                .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                    "AXFocusedUIElement",
                )))
                .ok()
                .and_then(|value| value.downcast::<AXUIElement>())
            {
                element = focused;
            }
        }
        let id = stable_element_id(context.pid, &element);
        let row = if notification == "AXUIElementDestroyed" {
            context
                .known
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&id)
                .cloned()
        } else {
            wait_event_element(context.pid, &element)
        };
        if let Some(row) = &row {
            context
                .known
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(id.clone(), row.clone());
        }
        wait_queue_event(
            &context.queue,
            NativeWaitEvent {
                notification,
                element_id: Some(id),
                element: row,
                app: None,
            },
        );
    }));
}

pub(super) fn wait_observer(
    app: Option<&RunningApplication>,
    baseline: &[ObservedElement],
    conditions: &[super::CompatibilityWaitCondition],
    control: &RequestControl,
) -> Result<NativeWaitObserver, EngineError> {
    control.check_before_dispatch()?;
    ACTIVE_WAIT_OBSERVERS
        .try_update(Ordering::AcqRel, Ordering::Acquire, |active| {
            (active < 4).then_some(active + 1)
        })
        .map_err(|_| EngineError::AccessibilityRead("wait_observer_capacity".into()))?;
    let queue = Arc::new(WaitEventQueue {
        events: Mutex::new(std::collections::VecDeque::new()),
        overflow: AtomicBool::new(false),
        stop: AtomicBool::new(false),
        stopped: AtomicBool::new(false),
    });
    let observer = NativeWaitObserver {
        queue: queue.clone(),
    };
    let app = app.cloned();
    let baseline = baseline.to_vec();
    let conditions = conditions.to_vec();
    let worker_control = control.clone();
    let (sender, ready) = std::sync::mpsc::sync_channel(1);
    let spawned = std::thread::Builder::new()
        .name("mcu-native-wait-events".into())
        .spawn(move || {
            struct Finished(Arc<WaitEventQueue>);
            impl Drop for Finished {
                fn drop(&mut self) {
                    self.0.stopped.store(true, Ordering::Release);
                    ACTIVE_WAIT_OBSERVERS.fetch_sub(1, Ordering::AcqRel);
                }
            }
            let _finished = Finished(queue.clone());
            objc2::rc::autoreleasepool(|_| {
                let workspace = wait_workspace_notifications(queue.clone());
                let _workspace_count = WorkspaceObserverCount::raise(workspace.observers.len());
                let pid = app.as_ref().map_or(0, |app| app.pid);
                let mut context = Box::new(WaitObserverContext {
                    pid,
                    app: app.clone(),
                    queue: queue.clone(),
                    known: Mutex::new(
                        baseline
                            .iter()
                            .map(|row| (row.id.clone(), row.clone()))
                            .collect(),
                    ),
                });
                let mut raw = std::ptr::null_mut();
                let mut retained = None;
                let mut registrations = Vec::new();
                let run_loop = unsafe { core_foundation_sys::runloop::CFRunLoopGetCurrent() };
                if pid > 0 {
                    let created = unsafe {
                        accessibility_sys::AXObserverCreate(pid, wait_ax_callback, &raw mut raw)
                    };
                    if created != 0 || raw.is_null() {
                        let _ = sender.send(Err(EngineError::AccessibilityRead(
                            "wait_ax_observer_create".into(),
                        )));
                        return;
                    }
                    retained = Some(unsafe { CFType::wrap_under_create_rule(raw.cast()) });
                    let root = AXUIElement::application(pid);
                    let _ = root.set_messaging_timeout(0.1);
                    let mut targets = vec![root];
                    for row in &baseline {
                        let wanted = matches!(row.role.as_deref(), Some("AXWindow" | "AXSheet"))
                            || conditions.iter().any(|condition| match condition {
                                super::CompatibilityWaitCondition::Element { selector, .. } => {
                                    super::compatibility_match(selector, row)
                                }
                                _ => false,
                            });
                        if wanted && let Some(element) = wait_retained_element(pid, &row.id) {
                            targets.push(element);
                        }
                    }
                    let names = [
                        "AXFocusedUIElementChanged",
                        "AXWindowCreated",
                        "AXMainWindowChanged",
                        "AXValueChanged",
                        "AXUIElementDestroyed",
                        "AXSheetCreated",
                        "AXCreated",
                        "AXLayoutChanged",
                    ];
                    for target in targets {
                        if worker_control.check_before_dispatch().is_err()
                            || queue.stop.load(Ordering::Acquire)
                        {
                            return;
                        }
                        let _ = target.set_messaging_timeout(0.1);
                        for name in names {
                            let name = CFString::from_static_string(name);
                            if unsafe {
                                accessibility_sys::AXObserverAddNotification(
                                    raw,
                                    target.as_concrete_TypeRef(),
                                    name.as_concrete_TypeRef(),
                                    (&raw mut *context).cast(),
                                )
                            } == 0
                            {
                                registrations.push((target.clone(), name));
                                ACTIVE_WAIT_REGISTRATIONS.fetch_add(1, Ordering::AcqRel);
                            }
                        }
                    }
                    let source = unsafe { accessibility_sys::AXObserverGetRunLoopSource(raw) };
                    unsafe {
                        core_foundation_sys::runloop::CFRunLoopAddSource(
                            run_loop,
                            source,
                            core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                        );
                    }
                }
                let _ = sender.send(Ok(()));
                let deadline = Instant::now() + Duration::from_secs(180);
                while !queue.stop.load(Ordering::Acquire)
                    && Instant::now() < deadline
                    && worker_control.check_before_dispatch().is_ok()
                {
                    unsafe {
                        core_foundation_sys::runloop::CFRunLoopRunInMode(
                            core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                            0.025,
                            0,
                        );
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                if !raw.is_null() {
                    let source = unsafe { accessibility_sys::AXObserverGetRunLoopSource(raw) };
                    unsafe {
                        core_foundation_sys::runloop::CFRunLoopRemoveSource(
                            run_loop,
                            source,
                            core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                        );
                    }
                    for (target, name) in registrations {
                        ACTIVE_WAIT_REGISTRATIONS.fetch_sub(1, Ordering::AcqRel);
                        unsafe {
                            accessibility_sys::AXObserverRemoveNotification(
                                raw,
                                target.as_concrete_TypeRef(),
                                name.as_concrete_TypeRef(),
                            );
                        }
                    }
                }
                drop(retained);
                drop(workspace);
            });
        });
    if spawned.is_err() {
        ACTIVE_WAIT_OBSERVERS.fetch_sub(1, Ordering::AcqRel);
        return Err(EngineError::AccessibilityRead(
            "wait_observer_thread".into(),
        ));
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        control.check_before_dispatch()?;
        if Instant::now() >= deadline {
            return Err(EngineError::AccessibilityRead(
                "wait_observer_start_timeout".into(),
            ));
        }
        match ready.recv_timeout(Duration::from_millis(10)) {
            Ok(value) => {
                value?;
                return Ok(observer);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(_) => {
                return Err(EngineError::AccessibilityRead(
                    "wait_observer_start_failed".into(),
                ));
            }
        }
    }
}
