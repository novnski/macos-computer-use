// Undocumented CGVirtualDisplay bridge, isolated from ordinary desktop operations.
// Provenance: native/AgentDesk.swift; Chromium virtual_display_mac_util.mm, DeskPad,
// BetterDisplay. Resolve every class/selector before sending; no visible-window fallback.
struct NativeVirtualDisplay {
    _object: objc2::rc::Retained<objc2::runtime::AnyObject>,
    id: u32,
    lost: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
fn desk_class(name: &str) -> Option<&'static objc2::runtime::AnyClass> {
    let name = std::ffi::CString::new(name).ok()?;
    objc2::runtime::AnyClass::get(&name)
}
fn desk_capability() -> DesktopValue {
    let required = [
        ("CGVirtualDisplay", "initWithDescriptor:"),
        ("CGVirtualDisplay", "applySettings:"),
        ("CGVirtualDisplay", "displayID"),
        ("CGVirtualDisplayMode", "initWithWidth:height:refreshRate:"),
        ("CGVirtualDisplayDescriptor", "setName:"),
        ("CGVirtualDisplayDescriptor", "setMaxPixelsWide:"),
        ("CGVirtualDisplayDescriptor", "setMaxPixelsHigh:"),
        ("CGVirtualDisplayDescriptor", "setSizeInMillimeters:"),
        ("CGVirtualDisplayDescriptor", "setVendorID:"),
        ("CGVirtualDisplayDescriptor", "setProductID:"),
        ("CGVirtualDisplayDescriptor", "setSerialNum:"),
        ("CGVirtualDisplayDescriptor", "setTerminationHandler:"),
        ("CGVirtualDisplaySettings", "setModes:"),
        ("CGVirtualDisplaySettings", "setHiDPI:"),
    ];
    let mut missing = required
        .into_iter()
        .filter(|(class, selector)| {
            let selector = std::ffi::CString::new(*selector).expect("constant selector");
            desk_class(class).is_none_or(|class| {
                class
                    .instance_method(objc2::runtime::Sel::register(&selector))
                    .is_none()
            })
        })
        .map(|(class, selector)| format!("{class} {selector}"))
        .collect::<Vec<_>>();
    let queue = desk_class("CGVirtualDisplayDescriptor").is_some_and(|class| {
        class.instance_method(objc2::sel!(setQueue:)).is_some()
            || class
                .instance_method(objc2::sel!(setDispatchQueue:))
                .is_some()
    });
    if !queue {
        missing.push("CGVirtualDisplayDescriptor setQueue:|setDispatchQueue:".into());
    }
    json!({"available":missing.is_empty(),"privateAPI":true,"missingSelectors":missing,"provenance":"Chromium virtual_display_mac_util.mm; native/AgentDesk.swift","hardwareGate":"real multi-display/rotation evidence required"})
}
#[link(name = "System")]
unsafe extern "C" {
    fn dispatch_get_global_queue(identifier: isize, flags: usize) -> *mut c_void;
}
impl NativeVirtualDisplay {
    fn create(width: u32, height: u32, hi_dpi: bool) -> Result<Self, EngineError> {
        if desk_capability()["available"] != true {
            return Err(desktop_error("agent_desk_unavailable"));
        }
        let display_class = desk_class("CGVirtualDisplay")
            .ok_or_else(|| desktop_error("agent_desk_unavailable"))?;
        let descriptor_class = desk_class("CGVirtualDisplayDescriptor")
            .ok_or_else(|| desktop_error("agent_desk_unavailable"))?;
        let mode_class = desk_class("CGVirtualDisplayMode")
            .ok_or_else(|| desktop_error("agent_desk_unavailable"))?;
        let settings_class = desk_class("CGVirtualDisplaySettings")
            .ok_or_else(|| desktop_error("agent_desk_unavailable"))?;
        let lost = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let callback_lost = lost.clone();
        let handler = block2::RcBlock::new(
            move |_display: *mut objc2::runtime::AnyObject,
                  _reason: *mut objc2::runtime::AnyObject| {
                callback_lost.store(true, Ordering::Release);
            },
        );
        // All objects and AX proxies remain confined to the desktop-owner thread.
        unsafe {
            let descriptor: objc2::rc::Retained<objc2::runtime::AnyObject> =
                objc2::msg_send![descriptor_class, new];
            let _: () = objc2::msg_send![&*descriptor,setName:&*NSString::from_str("macOS Computer Use Agent Desk")];
            let scale = if hi_dpi { 2 } else { 1 };
            let _: () = objc2::msg_send![&*descriptor,setMaxPixelsWide:width*scale];
            let _: () = objc2::msg_send![&*descriptor,setMaxPixelsHigh:height*scale];
            let size = objc2_foundation::NSSize::new(
                527.0 * f64::from(width) / 1920.0,
                527.0 * f64::from(height) / 1920.0,
            );
            let _: () = objc2::msg_send![&*descriptor,setSizeInMillimeters:size];
            let _: () = objc2::msg_send![&*descriptor,setVendorID:0x1D5Eu32];
            let _: () = objc2::msg_send![&*descriptor,setProductID:0xA6D5u32];
            let _: () = objc2::msg_send![&*descriptor,setSerialNum:3u32];
            let queue = &*dispatch_get_global_queue(0, 0).cast::<objc2::runtime::AnyObject>();
            if descriptor_class
                .instance_method(objc2::sel!(setQueue:))
                .is_some()
            {
                let _: () = objc2::msg_send![&*descriptor,setQueue:queue];
            } else {
                let _: () = objc2::msg_send![&*descriptor,setDispatchQueue:queue];
            }
            let _: () = objc2::msg_send![&*descriptor,setTerminationHandler:&*handler];
            let allocated: objc2::rc::Allocated<objc2::runtime::AnyObject> =
                objc2::msg_send![display_class, alloc];
            let object: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> =
                objc2::msg_send![allocated,initWithDescriptor:&*descriptor];
            let object = object.ok_or_else(|| desktop_error("agent_desk_creation_failed"))?;
            let id: u32 = objc2::msg_send![&*object, displayID];
            if id == 0 {
                return Err(desktop_error("agent_desk_creation_failed"));
            }
            let allocated: objc2::rc::Allocated<objc2::runtime::AnyObject> =
                objc2::msg_send![mode_class, alloc];
            let mode: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> = objc2::msg_send![allocated,initWithWidth:width as usize,height:height as usize,refreshRate:60.0f64];
            let mode = mode.ok_or_else(|| desktop_error("agent_desk_creation_failed"))?;
            let settings: objc2::rc::Retained<objc2::runtime::AnyObject> =
                objc2::msg_send![settings_class, new];
            let modes = objc2_foundation::NSArray::from_retained_slice(&[mode]);
            let _: () = objc2::msg_send![&*settings,setModes:&*modes];
            let _: () = objc2::msg_send![&*settings,setHiDPI:u32::from(hi_dpi)];
            let accepted: bool = objc2::msg_send![&*object,applySettings:&*settings];
            if !accepted {
                return Err(desktop_error("agent_desk_creation_failed"));
            }
            Ok(Self {
                _object: object,
                id,
                lost,
            })
        }
    }
}
fn desk_configure_origin(id: u32, x: i32, y: i32) -> Result<(), EngineError> {
    let display = CGDisplay::new(id);
    let configuration = display
        .begin_configuration()
        .map_err(|_| desktop_error("agent_desk_arrangement_failed"))?;
    if display
        .configure_display_origin(&configuration, x, y)
        .is_err()
    {
        let _ = display.cancel_configuration(&configuration);
        return Err(desktop_error("agent_desk_arrangement_failed"));
    }
    display
        .complete_configuration(
            &configuration,
            core_graphics::display::CGConfigureOption::ConfigureForAppOnly,
        )
        .map_err(|_| desktop_error("agent_desk_arrangement_failed"))
}

fn desk_sck_lists_display(id: u32, control: &RequestControl) -> Option<bool> {
    // This is a passive shareable-content query. A missing grant never opens a prompt.
    if !ScreenCaptureAccess.preflight() {
        return None;
    }
    use objc2_screen_capture_kit::SCShareableContent;
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let callback = block2::RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut objc2_foundation::NSError| {
            let result = if content.is_null() || !error.is_null() {
                None
            } else {
                Some(
                    unsafe { (&*content).displays() }
                        .iter()
                        .any(|display| unsafe { display.displayID() } == id),
                )
            };
            let _ = sender.send(result);
        },
    );
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(true,false,&callback);
    }
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if control.check_after_dispatch().is_err() {
            return None;
        }
        match receiver.recv_timeout(Duration::from_millis(20)) {
            Ok(result) => return result,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(_) => return None,
        }
    }
    None
}
