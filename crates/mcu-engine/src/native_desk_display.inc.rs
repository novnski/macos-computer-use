// Undocumented CGVirtualDisplay bridge, isolated from ordinary desktop operations.
// Provenance: native/AgentDesk.swift; Chromium virtual_display_mac_util.mm, DeskPad,
// BetterDisplay. Resolve every class/selector before sending; no visible-window fallback.
struct NativeVirtualDisplay {
    _object: objc2::rc::Retained<objc2::runtime::AnyObject>,
    id: u32,
    lost: std::sync::Arc<std::sync::atomic::AtomicBool>,
    creation_observations: Vec<DesktopValue>,
}
fn desk_class(name: &str) -> Option<&'static objc2::runtime::AnyClass> {
    let name = std::ffi::CString::new(name).ok()?;
    objc2::runtime::AnyClass::get(&name)
}
fn desk_capability() -> DesktopValue {
    if !crate::AGENT_DESK_RELEASE_AVAILABLE {
        return json!({"available":false,"reason":"excluded_from_release","missingSelectors":[]});
    }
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
struct DeskDisplayBaseline {
    id: u32,
    uuid: String,
    bounds: CGRect,
    mode: core_graphics::display::CGDisplayMode,
    main: bool,
}

fn desk_display_baseline(exclude: Option<u32>) -> Result<Vec<DeskDisplayBaseline>, EngineError> {
    let mut ids =
        CGDisplay::active_displays().map_err(|_| desktop_error("display_inventory_unavailable"))?;
    ids.retain(|id| Some(*id) != exclude);
    ids.sort_unstable();
    if ids.is_empty()
        || ids.len() > 32
        || ids.contains(&0)
        || ids.windows(2).any(|pair| pair[0] == pair[1])
    {
        return Err(desktop_error("agent_desk_ambiguous_display_inventory"));
    }
    ids.into_iter()
        .map(|id| {
            let display = CGDisplay::new(id);
            if display.is_in_mirror_set() {
                return Err(desktop_error("agent_desk_mirrored_user_display"));
            }
            let bounds = display.bounds();
            if !system_finite(desktop_cg_rect(bounds))
                || bounds.size.width <= 0.0
                || bounds.size.height <= 0.0
                || [bounds.origin.x, bounds.origin.y, bounds.origin.x + bounds.size.width, bounds.origin.y + bounds.size.height].iter().any(|value| {
                    value.fract() != 0.0
                        || *value < f64::from(i32::MIN)
                        || *value > f64::from(i32::MAX)
                })
            {
                return Err(desktop_error("agent_desk_invalid_display_geometry"));
            }
            let uuid = desktop_uuid(id)
                .ok_or_else(|| desktop_error("agent_desk_display_identity_unavailable"))?;
            let mode = display
                .display_mode()
                .filter(|mode| mode.refresh_rate().is_finite())
                .ok_or_else(|| desktop_error("agent_desk_display_mode_unavailable"))?;
            Ok(DeskDisplayBaseline {
                id,
                uuid,
                bounds,
                mode,
                main: display.is_main(),
            })
        })
        .collect()
}

fn desk_verify_display_baseline(
    before: &[DeskDisplayBaseline],
    added: Option<u32>,
) -> Result<(), EngineError> {
    let current = desk_display_baseline(added)?;
    if before.len() != current.len()
        || before.iter().zip(&current).any(|(before, after)| {
            before.id != after.id
                || before.uuid != after.uuid
                || before.main != after.main
                || desktop_cg_rect(before.bounds) != desktop_cg_rect(after.bounds)
                || before.mode.mode_id() != after.mode.mode_id()
                || before.mode.width() != after.mode.width()
                || before.mode.height() != after.mode.height()
                || before.mode.pixel_width() != after.mode.pixel_width()
                || before.mode.pixel_height() != after.mode.pixel_height()
                || before.mode.refresh_rate() != after.mode.refresh_rate()
                || before.mode.io_flags() != after.mode.io_flags()
        })
    {
        return Err(desktop_error("agent_desk_user_display_changed"));
    }
    Ok(())
}

fn desk_diagnostic_monotonic_micros() -> Option<u64> {
    let mut value = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: writable timespec and a read-only clock with a process-independent epoch.
    if unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &raw mut value) } != 0 {
        return None;
    }
    Some((value.tv_sec as u64).saturating_mul(1_000_000)
        .saturating_add(value.tv_nsec as u64 / 1_000))
}

// Temporary VM diagnostic. Reads actual WindowServer state without changing the UI.
fn desk_creation_observation(phase: &'static str, new_id: Option<u32>) -> Option<DesktopValue> {
    if !crate::private_engine_configuration()
        .ok()
        .flatten()
        .is_some()
    {
        return None;
    }
    let monotonic = desk_diagnostic_monotonic_micros();
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64;
    let mut ids = CGDisplay::active_displays().ok()?;
    ids.extend(new_id);
    ids.sort_unstable();
    ids.dedup();
    if ids.len() > 32 {
        return None;
    }
    let displays = ids
        .into_iter()
        .map(|id| {
            let display = CGDisplay::new(id);
            let mode = display.display_mode().map(|mode| {
                json!({
                    "id": mode.mode_id(), "width": mode.width(), "height": mode.height(),
                    "pixelWidth": mode.pixel_width(), "pixelHeight": mode.pixel_height()
                })
            });
            json!({"id":id,"online":display.is_online(),"active":display.is_active(),
            "bounds":desktop_rect(desktop_cg_rect(display.bounds())),"mode":mode})
        })
        .collect::<Vec<_>>();
    let rows = create_window_list(kCGWindowListExcludeDesktopElements, kCGNullWindowID)
        .and_then(create_description_from_array)?;
    let within_limit = rows.len() <= 1024;
    let id_key = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let owner_key = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let layer_key = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let bounds_key = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let windows = rows.iter().take(1024).filter(|row| dictionary_number(row, &layer_key) == Some(0))
        .filter_map(|row| {
            let bounds = row.find(&bounds_key)?.downcast::<CFDictionary>()?;
            let frame = CGRect::from_dict_representation(&bounds)?;
            let window_id = dictionary_number(&row, &id_key)?;
            let owner_pid = dictionary_number(&row, &owner_key)?;
            Some(json!({"id":window_id,"pid":owner_pid,
                "bounds":desktop_rect(desktop_cg_rect(frame))}))
        }).collect::<Vec<_>>();
    let expected_windows = rows
        .iter()
        .take(1024)
        .filter(|row| dictionary_number(row, &layer_key) == Some(0))
        .count();
    let complete = within_limit && windows.len() == expected_windows;
    Some(
        json!({"phase":phase,"unixMicros":timestamp,"monotonicMicros":monotonic,"sampleFinishedMonotonicMicros":desk_diagnostic_monotonic_micros(),"callerPid":std::process::id(),"complete":complete,"displays":displays,"windows":windows}),
    )
}

impl NativeVirtualDisplay {
    fn create(
        width: u32,
        height: u32,
        hi_dpi: bool,
        before: &[DeskDisplayBaseline],
        control: &RequestControl,
    ) -> Result<Self, EngineError> {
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
            let mut creation_observations = Vec::new();
            creation_observations.extend(desk_creation_observation("before_init", None));
            control.check_before_dispatch()?;
            desk_verify_display_baseline(before, None)?;
            let object: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> =
                objc2::msg_send![allocated,initWithDescriptor:&*descriptor];
            let object = object.ok_or_else(|| {
                EngineError::AccessibilityActionOutcomeUnknown("agent_desk_creation_failed".into())
            })?;
            let id: u32 = objc2::msg_send![&*object, displayID];
            creation_observations.extend(desk_creation_observation("after_init", Some(id)));
            if id == 0 {
                return Err(EngineError::AccessibilityActionOutcomeUnknown(
                "agent_desk_creation_failed".into(),
            ));
            }
            if CGDisplay::new(id).is_active() {
                return Err(EngineError::AccessibilityActionOutcomeUnknown(
                    "agent_desk_active_before_placement".into(),
                ));
            }
            let x = before.iter().map(|display| display.bounds.origin.x + display.bounds.size.width)
                .fold(0.0, f64::max) as i32;
            let y = before.iter().map(|display| display.bounds.origin.y + display.bounds.size.height)
                .fold(0.0, f64::max) as i32;
            creation_observations.extend(desk_creation_observation("before_origin", Some(id)));
            let placement = desk_configure_origin(id, x, y, before, control);
            creation_observations.extend(desk_creation_observation("after_origin", Some(id)));
            if let Err(error) = placement {
                return Err(EngineError::Structured {
                    code: "agent_desk_initial_placement_unavailable".into(),
                    message: format!("The new display could not be positioned before activation: {error}. Inspect the desktop before another action."),
                    details: json!({"outcome":"unknown","phase":"before_settings","creationObservations":creation_observations}),
                });
            }
            let early_display = CGDisplay::new(id);
            let early_bounds = early_display.bounds();
            if early_bounds.origin.x != f64::from(x)
                || early_bounds.origin.y != f64::from(y)
                || early_display.is_active()
            {
                return Err(EngineError::Structured {
                    code: "agent_desk_initial_placement_unconfirmed".into(),
                    message: "The inactive display did not confirm the requested early position. Inspect the desktop before another action.".into(),
                    details: json!({"outcome":"unknown","phase":"before_settings",
                        "activeBeforeSettings":early_display.is_active(),
                        "actualBounds":desktop_rect(desktop_cg_rect(early_bounds)),
                        "creationObservations":creation_observations}),
                });
            }
            let allocated: objc2::rc::Allocated<objc2::runtime::AnyObject> =
                objc2::msg_send![mode_class, alloc];
            let mode: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> = objc2::msg_send![allocated,initWithWidth:width as usize,height:height as usize,refreshRate:60.0f64];
            let mode = mode.ok_or_else(|| {
                EngineError::AccessibilityActionOutcomeUnknown("agent_desk_creation_failed".into())
            })?;
            let settings: objc2::rc::Retained<objc2::runtime::AnyObject> =
                objc2::msg_send![settings_class, new];
            let modes = objc2_foundation::NSArray::from_retained_slice(&[mode]);
            let _: () = objc2::msg_send![&*settings,setModes:&*modes];
            let _: () = objc2::msg_send![&*settings,setHiDPI:u32::from(hi_dpi)];
            creation_observations.extend(desk_creation_observation("before_settings", Some(id)));
            let accepted: bool = objc2::msg_send![&*object,applySettings:&*settings];
            creation_observations.extend(desk_creation_observation("after_settings", Some(id)));
            if !accepted {
                return Err(EngineError::AccessibilityActionOutcomeUnknown(
                "agent_desk_creation_failed".into(),
            ));
            }
            Ok(Self {
                _object: object,
                id,
                lost,
                creation_observations,
            })
        }
    }
}
fn desk_configure_origin(
    id: u32,
    x: i32,
    y: i32,
    before: &[DeskDisplayBaseline],
    control: &RequestControl,
) -> Result<(), EngineError> {
    let display = CGDisplay::new(id);
    desk_verify_display_baseline(before, Some(id))?;
    control.check_after_dispatch()?;
    let configuration = display
        .begin_configuration()
        .map_err(|_| desktop_error("agent_desk_arrangement_failed"))?;
    let staged = (|| {
        for original in before {
            CGDisplay::new(original.id)
                .configure_display_origin(
                    &configuration,
                    original.bounds.origin.x as i32,
                    original.bounds.origin.y as i32,
                )
                .map_err(|_| desktop_error("agent_desk_arrangement_failed"))?;
        }
        display
            .configure_display_origin(&configuration, x, y)
            .map_err(|_| desktop_error("agent_desk_arrangement_failed"))?;
        // Staging changes only the pending transaction. Check again before committing it.
        control.check_after_dispatch()?;
        desk_verify_display_baseline(before, Some(id))
    })();
    if let Err(error) = staged {
        let _ = display.cancel_configuration(&configuration);
        return Err(error);
    }
    display
        .complete_configuration(
            &configuration,
            core_graphics::display::CGConfigureOption::ConfigureForAppOnly,
        )
        .map_err(|_| desktop_error("agent_desk_arrangement_failed"))?;
    desk_verify_display_baseline(before, Some(id))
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
