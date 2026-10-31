    fn pointer_plan(
        app: &RunningApplication,
        requested: PointerRouteRequest,
        delivery: KeyDelivery,
    ) -> Result<PointerPlan, EngineError> {
        let app_kind = pointer_app_kind(app);
        let sky = skylight_pointer();
        let selected = if matches!(delivery, KeyDelivery::ForegroundLease) {
            if !matches!(requested, PointerRouteRequest::Auto) {
                return Err(EngineError::InvalidInput(
                    "pointer_route must be auto with foreground".to_string(),
                ));
            }
            PointerRoute::ForegroundSession
        } else {
            match requested {
            PointerRouteRequest::Auto => match app_kind {
                PointerAppKind::Appkit => PointerRoute::Pid,
                PointerAppKind::Chromium if sky.is_some() => PointerRoute::Skylight,
                PointerAppKind::Chromium => PointerRoute::Pid,
            },
            PointerRouteRequest::Pid => PointerRoute::Pid,
            PointerRouteRequest::Skylight => {
                if sky.is_none() {
                    return Err(EngineError::SkyLightUnavailable);
                }
                PointerRoute::Skylight
            }
            PointerRouteRequest::SkylightPrimer => {
                if sky.is_none() {
                    return Err(EngineError::SkyLightUnavailable);
                }
                PointerRoute::SkylightPrimer
            }
            }
        };
        Ok(PointerPlan {
            requested,
            selected,
            app_kind,
            skylight_available: sky.is_some(),
            skylight_aliases_core_graphics: sky.is_some_and(|state| state.aliases_core_graphics),
        })
    }

    fn pointer_app_kind(app: &RunningApplication) -> PointerAppKind {
        pointer_app_kind_checked(app).unwrap_or(PointerAppKind::Appkit)
    }

    fn chromium_helper_marker(path: &Path) -> Option<bool> {
        let entries = match std::fs::read_dir(path) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(false),
            Err(_) => return None,
        };
        let mut incomplete = false;
        for (index, entry) in entries.enumerate() {
            if index >= 512 { return None; }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => { incomplete = true; continue; }
            };
            let name = entry.file_name();
            let Some(name) = name.to_str() else { incomplete = true; continue; };
            if name.ends_with(".app") && name.contains("Helper (Renderer)") {
                return Some(true);
            }
        }
        (!incomplete).then_some(false)
    }

    fn chromium_versions_marker(path: &Path) -> Option<bool> {
        let entries = match std::fs::read_dir(path) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Some(false),
            Err(_) => return None,
        };
        let mut incomplete = false;
        for (index, entry) in entries.enumerate() {
            if index >= 64 { return None; }
            let version = match entry {
                Ok(entry) => entry,
                Err(_) => { incomplete = true; continue; }
            };
            match chromium_helper_marker(&version.path().join("Helpers")) {
                Some(true) => return Some(true),
                Some(false) => {}
                None => incomplete = true,
            }
        }
        (!incomplete).then_some(false)
    }

    fn pointer_app_kind_checked(app: &RunningApplication) -> Option<PointerAppKind> {
        let native = NSRunningApplication::runningApplicationWithProcessIdentifier(app.pid)
            .filter(|candidate| candidate.processIdentifier() == app.pid && !candidate.isTerminated())
            .or_else(|| {
                // The direct AppKit PID lookup can briefly be nil for a live app. Resolve the
                // same PID from Workspace before classifying it as a non-Chromium target.
                NSWorkspace::sharedWorkspace().runningApplications().iter()
                    .find(|candidate| candidate.processIdentifier() == app.pid && !candidate.isTerminated())
            })?;
        let path = native.bundleURL().and_then(|url| url.path())?;
        let frameworks = Path::new(&path.to_string()).join("Contents/Frameworks");
        let entries = match std::fs::read_dir(&frameworks) {
            Ok(entries) => entries,
            // Many AppKit bundles have no Frameworks directory. Other filesystem failures
            // do not prove an app is non-Chromium, so typed keys must fail closed.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Some(PointerAppKind::Appkit);
            }
            Err(_) => return None,
        };
        // A negative classification is trustworthy only after exhausting every bounded read.
        // Keep scanning past unreadable entries: a later positive marker is still proof of
        // Chromium. An incomplete/truncated negative stays unknown and fails typed keys closed.
        let mut incomplete = false;
        for (index, entry) in entries.enumerate() {
            if index >= 512 { return None; }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => { incomplete = true; continue; }
            };
            let name = entry.file_name();
            let Some(name) = name.to_str() else { incomplete = true; continue; };
            if matches!(
                name,
                "Electron Framework.framework" | "Chromium Embedded Framework.framework"
            ) || (name.ends_with(".app") && name.contains("Helper (Renderer)"))
            {
                return Some(PointerAppKind::Chromium);
            }
            if !name.ends_with(".framework") {
                continue;
            }
            match chromium_versions_marker(&entry.path().join("Versions")) {
                Some(true) => return Some(PointerAppKind::Chromium),
                Some(false) => {}
                None => incomplete = true,
            }
        }
        (!incomplete).then_some(PointerAppKind::Appkit)
    }

    fn routed_mouse_event(
        _source: CGEventSource,
        prepared: &PreparedPointerTarget,
        event_type: CGEventType,
        button: CGMouseButton,
        click_count: i64,
        point: CGPoint,
    ) -> Result<CGEvent, EngineError> {
        let event_number = POINTER_EVENT_NUMBER.fetch_add(1, Ordering::Relaxed);
        let ns_event = NSEvent::mouseEventWithType_location_modifierFlags_timestamp_windowNumber_context_eventNumber_clickCount_pressure(
            appkit_event_type(event_type),
            NSPoint::new(point.x, point.y),
            NSEventModifierFlags::empty(),
            NSProcessInfo::processInfo().systemUptime(),
            isize::try_from(prepared.window_id).unwrap_or(isize::MAX),
            None,
            isize::try_from(event_number).unwrap_or(isize::MAX),
            isize::try_from(click_count).unwrap_or(isize::MAX),
            if matches!(
                event_type,
                CGEventType::LeftMouseDown
                    | CGEventType::RightMouseDown
                    | CGEventType::OtherMouseDown
                    | CGEventType::LeftMouseDragged
                    | CGEventType::RightMouseDragged
                    | CGEventType::OtherMouseDragged
            ) {
                1.0
            } else {
                0.0
            },
        )
        .ok_or(EngineError::EventCreation)?;
        let event = core_graphics_event(&ns_event)?;
        event.set_flags(prepared.modifiers);
        event.set_location(point);
        event.set_integer_value_field(EventField::MOUSE_EVENT_BUTTON_NUMBER, button as i64);
        event.set_integer_value_field(EventField::MOUSE_EVENT_SUB_TYPE, 3);
        event.set_integer_value_field(EventField::MOUSE_EVENT_CLICK_STATE, click_count);
        event.set_integer_value_field(EventField::MOUSE_EVENT_NUMBER, event_number);
        event.set_double_value_field(
            EventField::MOUSE_EVENT_PRESSURE,
            if matches!(
                event_type,
                CGEventType::LeftMouseDown
                    | CGEventType::RightMouseDown
                    | CGEventType::OtherMouseDown
                    | CGEventType::LeftMouseDragged
                    | CGEventType::RightMouseDragged
                    | CGEventType::OtherMouseDragged
            ) {
                1.0
            } else {
                0.0
            },
        );
        event.set_integer_value_field(
            EventField::EVENT_TARGET_UNIX_PROCESS_ID,
            i64::from(prepared.app.pid),
        );
        event.set_integer_value_field(
            EventField::MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER,
            i64::from(prepared.window_id),
        );
        event.set_integer_value_field(
            EventField::MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER_THAT_CAN_HANDLE_THIS_EVENT,
            i64::from(prepared.window_id),
        );
        let local = CGPoint::new(
            point.x - prepared.window_bounds.origin.x,
            point.y - prepared.window_bounds.origin.y,
        );
        let Some(set_location) = set_window_location() else {
            return Err(EngineError::WindowRoutingUnavailable);
        };
        // SAFETY: the function was resolved by its CoreGraphics symbol and the event remains alive.
        unsafe { set_location(event.as_ptr(), local) };
        Ok(event)
    }

    fn prepare_pointer_primer(
        source: CGEventSource,
        prepared: &PreparedPointerTarget,
    ) -> Result<(CGEvent, CGEvent), EngineError> {
        let point = offscreen_point();
        let down = routed_mouse_event(
            source.clone(),
            prepared,
            CGEventType::LeftMouseDown,
            CGMouseButton::Left,
            1,
            point,
        )?;
        let up = routed_mouse_event(
            source,
            prepared,
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
            1,
            point,
        )?;
        Ok((down, up))
    }

    fn offscreen_point() -> CGPoint {
        let Ok(displays) = CGDisplay::active_displays() else {
            return CGPoint::new(-32_768.0, -32_768.0);
        };
        let mut min_x = 0.0_f64;
        let mut min_y = 0.0_f64;
        for id in displays {
            let bounds = CGDisplay::new(id).bounds();
            min_x = min_x.min(bounds.origin.x);
            min_y = min_y.min(bounds.origin.y);
        }
        CGPoint::new(min_x - 32.0, min_y - 32.0)
    }

    fn button_types(button: PointerButton) -> (CGEventType, CGEventType, CGMouseButton) {
        match button {
            PointerButton::Left => (
                CGEventType::LeftMouseDown,
                CGEventType::LeftMouseUp,
                CGMouseButton::Left,
            ),
            PointerButton::Right => (
                CGEventType::RightMouseDown,
                CGEventType::RightMouseUp,
                CGMouseButton::Right,
            ),
            PointerButton::Middle => (
                CGEventType::OtherMouseDown,
                CGEventType::OtherMouseUp,
                CGMouseButton::Center,
            ),
        }
    }

    fn hold_pointer(
        pid: i32,
        duration_ms: u64,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        let deadline = Instant::now() + Duration::from_millis(duration_ms);
        while Instant::now() < deadline {
            dispatched_pointer_checkpoint(pid, checkpoint)?;
            std::thread::sleep(
                Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
        Ok(())
    }

    fn dispatched_pointer_checkpoint(
        pid: i32,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        match checkpoint() {
            Ok(()) => Ok(()),
            Err(
                EngineError::InterventionMonitorUnavailable
                | EngineError::UserInteractionActive(_)
                | EngineError::UserInterventionRequiresObservation,
            ) => Err(EngineError::InputInterrupted),
            Err(EngineError::ForegroundChanged) if process_terminated(pid) => {
                Err(EngineError::AppTerminatedDuringInput)
            }
            Err(error) => Err(error),
        }
    }

    fn pointer_route_result(
        prepared: &PreparedPointerTarget,
        primer_sent: bool,
        button_released: Option<bool>,
        previous_pointer: Option<CGPoint>,
        pointer_restored: Option<bool>,
    ) -> PointerRouteResult {
        PointerRouteResult {
            route: prepared.plan.selected,
            app_kind: prepared.plan.app_kind,
            requested_route: prepared.plan.requested,
            skylight_available: prepared.plan.skylight_available,
            skylight_aliases_core_graphics: prepared.plan.skylight_aliases_core_graphics,
            primer_sent,
            window_id: prepared.window_id,
            point: PointerPoint {
                x: prepared.point.x,
                y: prepared.point.y,
            },
            hardware_pointer_moved: matches!(prepared.plan.selected, PointerRoute::ForegroundSession),
            synthetic_focus: prepared.synthetic_focus,
            previous_pointer: previous_pointer.map(|point| PointerPoint {
                x: point.x,
                y: point.y,
            }),
            pointer_restored,
            button_released,
        }
    }

    fn synthetic_focus_events(
        _source: CGEventSource,
        pid: i32,
    ) -> Result<(CGEvent, CGEvent), EngineError> {
        let make = |active: bool| {
            // Exact production/reference key-focus envelope: type 21 with subtype 0x8000/0x4000,
            // no flags, window or timestamp. It is PID-local and never activates the app.
            let ns_event = NSEvent::otherEventWithType_location_modifierFlags_timestamp_windowNumber_context_subtype_data1_data2(
                NSEventType(21),
                NSPoint::new(0.0, 0.0),
                NSEventModifierFlags::empty(),
                0.0,
                0,
                None,
                if active { i16::MIN } else { 0x4000 },
                0,
                0,
            )
            .ok_or(EngineError::EventCreation)?;
            let event = core_graphics_event(&ns_event)?;
            event.set_integer_value_field(
                EventField::EVENT_TARGET_UNIX_PROCESS_ID,
                i64::from(pid),
            );
            Ok::<_, EngineError>(event)
        };
        Ok((make(true)?, make(false)?))
    }

    fn appkit_event_type(event_type: CGEventType) -> NSEventType {
        match event_type {
            CGEventType::LeftMouseDown => NSEventType::LeftMouseDown,
            CGEventType::LeftMouseUp => NSEventType::LeftMouseUp,
            CGEventType::RightMouseDown => NSEventType::RightMouseDown,
            CGEventType::RightMouseUp => NSEventType::RightMouseUp,
            CGEventType::OtherMouseDown => NSEventType::OtherMouseDown,
            CGEventType::OtherMouseUp => NSEventType::OtherMouseUp,
            CGEventType::MouseMoved => NSEventType::MouseMoved,
            _ => NSEventType(event_type as usize),
        }
    }

    fn core_graphics_event(event: &NSEvent) -> Result<CGEvent, EngineError> {
        // SAFETY: NSEvent's CGEvent selector returns a borrowed live CGEventRef or null.
        let raw: *mut c_void = unsafe { objc2::msg_send![event, CGEvent] };
        if raw.is_null() {
            return Err(EngineError::EventCreation);
        }
        // SAFETY: NSEvent retains the CGEvent; retain once more for the foreign-types owner below.
        unsafe { CFRetain(raw.cast_const()) };
        // SAFETY: the retain above transfers one live ownership count into this wrapper.
        Ok(unsafe { CGEvent::from_ptr(raw.cast()) })
    }

    fn post_pointer_event(event: &CGEvent, pid: i32, route: PointerRoute) {
        match route {
            PointerRoute::Pid => event.post_to_pid(pid),
            PointerRoute::Skylight | PointerRoute::SkylightPrimer => {
                if let Some(sky) = skylight_pointer() {
                    // SAFETY: the function was resolved from SkyLight with the documented ABI.
                    unsafe { (sky.post)(pid, event.as_ptr()) };
                }
            }
            PointerRoute::ForegroundSession => event.post(CGEventTapLocation::Session),
        }
    }

    fn skylight_pointer() -> Option<&'static SkyLightPointer> {
        SKYLIGHT_POINTER
            .get_or_init(|| {
                // Provenance: production PointerRoute.swift and Cua's documented macOS route use
                // SLEventPostToPid(pid_t, CGEventRef) from the SkyLight private framework.
                // SAFETY: static paths/names are NUL-terminated and null symbols are rejected.
                let handle = unsafe {
                    libc::dlopen(
                        c"/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight".as_ptr(),
                        libc::RTLD_LAZY | libc::RTLD_LOCAL,
                    )
                };
                if handle.is_null() {
                    return None;
                }
                // SAFETY: the handle is intentionally kept open for the process lifetime.
                let symbol = unsafe { libc::dlsym(handle, c"SLEventPostToPid".as_ptr()) };
                if symbol.is_null() {
                    return None;
                }
                // SAFETY: dlsym returned the named function; the public symbol is compared only.
                let public = unsafe {
                    libc::dlsym(libc::RTLD_DEFAULT, c"CGEventPostToPid".as_ptr())
                };
                Some(SkyLightPointer {
                    // SAFETY: SLEventPostToPid has this caller-side signature.
                    post: unsafe {
                        std::mem::transmute::<*mut std::ffi::c_void, PostPointerToPid>(symbol)
                    },
                    aliases_core_graphics: !public.is_null() && public == symbol,
                })
            })
            .as_ref()
    }

    fn set_window_location() -> Option<SetWindowLocation> {
        *SET_WINDOW_LOCATION.get_or_init(|| {
            // CGEventSetWindowLocation is the isolated window-local routing symbol used by the
            // production worker. SAFETY: the static symbol name is NUL-terminated.
            let symbol = unsafe {
                libc::dlsym(libc::RTLD_DEFAULT, c"CGEventSetWindowLocation".as_ptr())
            };
            (!symbol.is_null()).then(|| {
                // SAFETY: dlsym returned the named CoreGraphics function.
                unsafe {
                    std::mem::transmute::<*mut std::ffi::c_void, SetWindowLocation>(symbol)
                }
            })
        })
    }
