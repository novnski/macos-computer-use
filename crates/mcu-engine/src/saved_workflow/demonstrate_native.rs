//! Process-scoped mouse-button and AX notifications. No keyboard event mask or AXValue read.
use super::super::fail;
use crate::EngineError;
use accessibility_sys::{
    AXObserverAddNotification, AXObserverCreate, AXObserverGetRunLoopSource, AXObserverRef,
    AXUIElementCopyAttributeValue, AXUIElementCreateApplication, AXUIElementRef,
    AXUIElementSetMessagingTimeout,
};
use core_foundation::{base::TCFType, string::CFString};
use core_foundation_sys::{
    array::{CFArrayGetCount, CFArrayGetValueAtIndex},
    base::{CFGetTypeID, CFHash, CFRelease, CFRetain, CFTypeRef},
    mach_port::{CFMachPortCreateRunLoopSource, CFMachPortInvalidate, CFMachPortRef},
    runloop::{
        CFRunLoopAddSource, CFRunLoopGetCurrent, CFRunLoopRemoveSource, CFRunLoopRunInMode,
        kCFRunLoopDefaultMode,
    },
    string::CFStringRef,
};
use core_graphics::{geometry::CGPoint, sys::CGEventRef};
use std::{
    ffi::c_void,
    ptr,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};
#[derive(Debug)]
pub(super) enum Event {
    Click {
        x: f64,
        y: f64,
        button: &'static str,
        count: u32,
    },
    Notification {
        identity: u64,
        name: String,
        menu_path: Option<Vec<String>>,
    },
    Gap,
}
pub(super) struct Monitor {
    pub(super) receiver: mpsc::Receiver<Event>,
    pub(super) registrations: usize,
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}
impl Drop for Monitor {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}
type TapCallback = unsafe extern "C" fn(*const c_void, u32, CGEventRef, *mut c_void) -> CGEventRef;
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventTapCreateForPid(
        pid: i32,
        placement: u32,
        options: u32,
        mask: u64,
        callback: TapCallback,
        info: *mut c_void,
    ) -> CFMachPortRef;
    fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
    fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
}
struct Context {
    sender: mpsc::SyncSender<Event>,
    tap: CFMachPortRef,
    gap: AtomicBool,
}
unsafe extern "C" fn mouse(
    _proxy: *const c_void,
    kind: u32,
    event: CGEventRef,
    info: *mut c_void,
) -> CGEventRef {
    if info.is_null() {
        return event;
    }
    let context = unsafe { &*(info as *const Context) };
    if kind >= 0xffff_fffe {
        context.gap.store(true, Ordering::Release);
        if !context.tap.is_null() {
            unsafe {
                CGEventTapEnable(context.tap, true);
            }
        }
        return event;
    }
    if unsafe { CGEventGetIntegerValueField(event, 41) } == i64::from(std::process::id()) {
        return event;
    }
    if kind == 1 || kind == 3 {
        let point = unsafe { CGEventGetLocation(event) };
        let count = unsafe { CGEventGetIntegerValueField(event, 1) }.clamp(1, 3) as u32;
        if context
            .sender
            .try_send(Event::Click {
                x: point.x,
                y: point.y,
                button: if kind == 3 { "right" } else { "left" },
                count,
            })
            .is_err()
        {
            context.gap.store(true, Ordering::Release);
        }
    }
    event
}
unsafe extern "C" fn notification(
    _observer: AXObserverRef,
    element: AXUIElementRef,
    name: CFStringRef,
    info: *mut c_void,
) {
    if info.is_null() {
        return;
    }
    let context = unsafe { &*(info as *const Context) };
    let name = unsafe { CFString::wrap_under_get_rule(name) }.to_string();
    let path = if name == "AXMenuItemSelected" {
        Some(unsafe { menu_path(element) })
    } else {
        None
    };
    let event = Event::Notification {
        identity: unsafe { CFHash(element.cast()) } as u64,
        name,
        menu_path: path,
    };
    if context.sender.try_send(event).is_err() {
        context.gap.store(true, Ordering::Release);
    }
}
unsafe fn attribute(element: AXUIElementRef, name: &str) -> CFTypeRef {
    let name = CFString::new(name);
    let mut result = ptr::null();
    let code =
        unsafe { AXUIElementCopyAttributeValue(element, name.as_concrete_TypeRef(), &mut result) };
    if code == 0 { result } else { ptr::null() }
}
unsafe fn menu_path(element: AXUIElementRef) -> Vec<String> {
    let mut result = Vec::new();
    let mut current = unsafe { CFRetain(element.cast()) } as AXUIElementRef;
    let deadline = Instant::now() + Duration::from_millis(400);
    for _ in 0..30 {
        if current.is_null() || Instant::now() > deadline {
            break;
        }
        unsafe {
            AXUIElementSetMessagingTimeout(current, 0.1);
        }
        let role = unsafe { attribute(current, "AXRole") };
        let role_name = if !role.is_null() && unsafe { CFGetTypeID(role) } == CFString::type_id() {
            unsafe { CFString::wrap_under_get_rule(role.cast()) }.to_string()
        } else {
            String::new()
        };
        if !role.is_null() {
            unsafe {
                CFRelease(role);
            }
        }
        if matches!(role_name.as_str(), "AXMenuItem" | "AXMenuBarItem") {
            let title = unsafe { attribute(current, "AXTitle") };
            if !title.is_null() {
                if unsafe { CFGetTypeID(title) } == CFString::type_id() {
                    let title = unsafe { CFString::wrap_under_get_rule(title.cast()) }.to_string();
                    if !title.is_empty() {
                        result.push(title);
                    }
                }
                unsafe {
                    CFRelease(title);
                }
            }
        }
        let parent = unsafe { attribute(current, "AXParent") };
        unsafe {
            CFRelease(current.cast());
        }
        current = parent as AXUIElementRef;
    }
    if !current.is_null() {
        unsafe {
            CFRelease(current.cast());
        }
    }
    result.reverse();
    result
}
unsafe fn register_tree(
    observer: AXObserverRef,
    element: AXUIElementRef,
    context: *mut c_void,
    depth: usize,
    budget: &mut usize,
    registered: &mut std::collections::HashSet<u64>,
    deadline: Instant,
) {
    if depth > 30 || *budget == 0 || Instant::now() > deadline {
        return;
    }
    *budget -= 1;
    let hash = unsafe { CFHash(element.cast()) } as u64;
    unsafe {
        AXUIElementSetMessagingTimeout(element, 0.1);
    }
    if registered.insert(hash) {
        for name in [
            "AXValueChanged",
            "AXSelectedChildrenChanged",
            "AXSelectedRowsChanged",
        ] {
            let name = CFString::new(name);
            unsafe {
                AXObserverAddNotification(observer, element, name.as_concrete_TypeRef(), context);
            }
        }
    }
    let children = unsafe { attribute(element, "AXChildren") };
    if children.is_null() {
        return;
    }
    let count = unsafe { CFArrayGetCount(children.cast()) };
    for i in 0..count.min(800) {
        let child = unsafe { CFArrayGetValueAtIndex(children.cast(), i) } as AXUIElementRef;
        unsafe {
            register_tree(
                observer,
                child,
                context,
                depth + 1,
                budget,
                registered,
                deadline,
            );
        }
    }
    unsafe {
        CFRelease(children);
    }
}
pub(super) fn start(pid: i32) -> Result<Monitor, EngineError> {
    let (sender, receiver) = mpsc::sync_channel(1024);
    let (ready_tx, ready_rx) = mpsc::sync_channel(1);
    let stop = Arc::new(AtomicBool::new(false));
    let stopped = stop.clone();
    let join = std::thread::Builder::new()
        .name("workflow-demonstration".into())
        .spawn(move || unsafe {
            let mut context = Box::new(Context {
                sender,
                tap: ptr::null_mut(),
                gap: AtomicBool::new(false),
            });
            let info = (&mut *context as *mut Context).cast();
            let mut observer: AXObserverRef = ptr::null_mut();
            if AXObserverCreate(pid, notification, &mut observer) != 0 || observer.is_null() {
                let _ = ready_tx.send(0usize);
                return;
            }
            let app = AXUIElementCreateApplication(pid);
            let mut registrations = 0;
            for name in [
                "AXFocusedUIElementChanged",
                "AXWindowCreated",
                "AXSheetCreated",
                "AXMenuItemSelected",
                "AXValueChanged",
                "AXSelectedChildrenChanged",
                "AXSelectedRowsChanged",
            ] {
                let name = CFString::new(name);
                if AXObserverAddNotification(observer, app, name.as_concrete_TypeRef(), info) == 0 {
                    registrations += 1;
                }
            }
            let mut registered = std::collections::HashSet::new();
            register_tree(
                observer,
                app,
                info,
                0,
                &mut 800,
                &mut registered,
                Instant::now() + Duration::from_millis(500),
            );
            // defaultTap, head insertion, mouse buttons only; never listenOnly or key events.
            let tap = CGEventTapCreateForPid(pid, 0, 0, (1u64 << 1) | (1u64 << 3), mouse, info);
            context.tap = tap;
            if registrations == 0 || tap.is_null() {
                if !tap.is_null() {
                    CFMachPortInvalidate(tap);
                    CFRelease(tap.cast());
                }
                CFRelease(app.cast());
                CFRelease(observer.cast());
                let _ = ready_tx.send(0usize);
                return;
            }
            let source = CFMachPortCreateRunLoopSource(ptr::null(), tap, 0);
            if source.is_null() {
                CFMachPortInvalidate(tap);
                CFRelease(tap.cast());
                CFRelease(app.cast());
                CFRelease(observer.cast());
                let _ = ready_tx.send(0usize);
                return;
            }
            let runloop = CFRunLoopGetCurrent();
            let ax_source = AXObserverGetRunLoopSource(observer);
            CFRunLoopAddSource(runloop, source, kCFRunLoopDefaultMode);
            CFRunLoopAddSource(runloop, ax_source, kCFRunLoopDefaultMode);
            let _ = ready_tx.send(registrations);
            let mut tick = 0;
            while !stopped.load(Ordering::Acquire) {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.03, 1);
                if context.gap.swap(false, Ordering::AcqRel) {
                    let _ = context.sender.try_send(Event::Gap);
                }
                tick += 1;
                if tick % 30 == 0 {
                    register_tree(
                        observer,
                        app,
                        info,
                        0,
                        &mut 800,
                        &mut registered,
                        Instant::now() + Duration::from_millis(500),
                    );
                }
            }
            CFRunLoopRemoveSource(runloop, source, kCFRunLoopDefaultMode);
            CFRunLoopRemoveSource(runloop, ax_source, kCFRunLoopDefaultMode);
            CFMachPortInvalidate(tap);
            CFRelease(source.cast());
            CFRelease(tap.cast());
            CFRelease(app.cast());
            CFRelease(observer.cast());
        })
        .map_err(|_| {
            fail(
                "demonstration_unavailable",
                "Cannot start the native demonstration observer",
            )
        })?;
    let registrations = ready_rx.recv_timeout(Duration::from_secs(3)).unwrap_or(0);
    let monitor = Monitor {
        registrations,
        receiver,
        stop,
        join: Some(join),
    };
    if registrations == 0 {
        return Err(fail(
            "demonstration_unavailable",
            "AX notifications and a process-scoped mouse tap are both required; nothing was recorded",
        ));
    }
    Ok(monitor)
}
