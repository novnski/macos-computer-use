struct NativeDeskObserver {
    observer: CFType,
    source: core_foundation_sys::runloop::CFRunLoopSourceRef,
}
unsafe extern "C" fn desk_observer_callback(
    _observer: accessibility_sys::AXObserverRef,
    _element: AXUIElementRef,
    _notification: core_foundation_sys::string::CFStringRef,
    _context: *mut c_void,
) {
}
impl NativeDeskObserver {
    fn new(pid: i32) -> Option<Self> {
        let mut observer = std::ptr::null_mut();
        let root = AXUIElement::application(pid);
        let notification = CFString::from_static_string("AXWindowCreated");
        unsafe {
            if accessibility_sys::AXObserverCreate(pid, desk_observer_callback, &raw mut observer)
                != 0
                || observer.is_null()
            {
                return None;
            }
            let owned = CFType::wrap_under_create_rule(observer.cast());
            if accessibility_sys::AXObserverAddNotification(
                observer,
                root.as_concrete_TypeRef(),
                notification.as_concrete_TypeRef(),
                std::ptr::null_mut(),
            ) != 0
            {
                return None;
            }
            let source = accessibility_sys::AXObserverGetRunLoopSource(observer);
            core_foundation_sys::runloop::CFRunLoopAddSource(
                core_foundation_sys::runloop::CFRunLoopGetCurrent(),
                source,
                core_foundation_sys::runloop::kCFRunLoopDefaultMode,
            );
            Some(Self {
                observer: owned,
                source,
            })
        }
    }
}
impl Drop for NativeDeskObserver {
    fn drop(&mut self) {
        unsafe {
            core_foundation_sys::runloop::CFRunLoopRemoveSource(
                core_foundation_sys::runloop::CFRunLoopGetCurrent(),
                self.source,
                core_foundation_sys::runloop::kCFRunLoopDefaultMode,
            );
        }
        let _ = &self.observer;
    }
}
type DeskAXWindow = unsafe extern "C" fn(AXUIElementRef, *mut u32) -> i32;
pub(super) fn topology_window_id(element: &AXUIElement) -> Option<u32> {
    static FUNCTION: OnceLock<Option<DeskAXWindow>> = OnceLock::new();
    let function = FUNCTION
        .get_or_init(|| {
            desktop_symbol(&["_AXUIElementGetWindow"])
                .map(|pointer| unsafe { std::mem::transmute::<*mut c_void, DeskAXWindow>(pointer) })
        })
        .as_ref()?;
    let mut id = 0;
    (unsafe { function(element.as_concrete_TypeRef(), &raw mut id) } == 0 && id != 0).then_some(id)
}
fn desk_window_owner(id: u32) -> Result<Option<i32>, EngineError> {
    let list = create_window_list(kCGWindowListExcludeDesktopElements, kCGNullWindowID)
        .ok_or(EngineError::WindowNotFound)?;
    let rows = create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
    if rows.len() > 16384 {
        return Err(desktop_error("window_inventory_limit"));
    }
    Ok(rows.iter().find_map(|row| {
        (dictionary_number(&row, &CFString::from_static_string("kCGWindowNumber"))
            == Some(i64::from(id)))
        .then(|| {
            dictionary_number(&row, &CFString::from_static_string("kCGWindowOwnerPID"))
                .and_then(|pid| i32::try_from(pid).ok())
        })
        .flatten()
    }))
}
fn desk_window_frame(element: &AXUIElement) -> Option<WindowBounds> {
    let point = ax_point(element, kAXPositionAttribute)?;
    let size = ax_size(element, kAXSizeAttribute)?;
    let frame = WindowBounds {
        x: point.x,
        y: point.y,
        width: size.width,
        height: size.height,
    };
    system_finite(frame).then_some(frame)
}
fn desk_apply_frame(
    element: &AXUIElement,
    frame: WindowBounds,
) -> Result<WindowBounds, EngineError> {
    if let Some(current) = desk_window_frame(element)
        && system_bounds_equal(current, frame)
    {
        return Ok(current);
    }
    let point = CGPoint::new(frame.x, frame.y);
    let size = CGSize::new(frame.width, frame.height);
    system_set_geometry(
        element,
        kAXPositionAttribute,
        kAXValueTypeCGPoint,
        (&raw const point).cast(),
    )
    .map_err(|_| EngineError::AccessibilityActionOutcomeUnknown("AXPosition".into()))?;
    if desk_window_frame(element).is_none_or(|current| {
        (current.width - frame.width).abs() > 1.0 || (current.height - frame.height).abs() > 1.0
    }) {
        system_set_geometry(
            element,
            kAXSizeAttribute,
            kAXValueTypeCGSize,
            (&raw const size).cast(),
        )
        .map_err(|_| EngineError::AccessibilityActionOutcomeUnknown("AXSize".into()))?;
        system_set_geometry(
            element,
            kAXPositionAttribute,
            kAXValueTypeCGPoint,
            (&raw const point).cast(),
        )
        .map_err(|_| EngineError::AccessibilityActionOutcomeUnknown("AXPosition".into()))?;
    }
    desk_window_frame(element).ok_or_else(|| desktop_error("window_frame_unavailable"))
}
fn desk_on_display(frame: WindowBounds, id: u32) -> bool {
    CGDisplay::new(id).bounds().contains(&CGPoint::new(
        frame.x + frame.width / 2.0,
        frame.y + frame.height / 2.0,
    ))
}
fn desk_restore_destination(original: WindowBounds, desk: Option<u32>) -> WindowBounds {
    if CGDisplay::active_displays()
        .unwrap_or_default()
        .into_iter()
        .any(|id| Some(id) != desk && desk_on_display(original, id))
    {
        return original;
    }
    let main = desktop_visible_frame(CGDisplay::main().id)
        .unwrap_or_else(|| desktop_cg_rect(CGDisplay::main().bounds()));
    WindowBounds {
        x: main.x + 40.0,
        y: main.y + 40.0,
        width: original.width.min((main.width - 80.0).max(100.0)),
        height: original.height.min((main.height - 80.0).max(100.0)),
    }
}
