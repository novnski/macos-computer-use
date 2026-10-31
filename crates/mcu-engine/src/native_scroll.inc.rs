    #[derive(Clone, Copy)]
    struct WheelSession {
        inverted: bool,
        source: WheelInversionSource,
        natural_scrolling: bool,
    }

    struct WheelProbeContext {
        result: std::sync::mpsc::SyncSender<bool>,
    }

    static WHEEL_CALIBRATION: OnceLock<Mutex<Option<(bool, bool, WheelInversionSource)>>> =
        OnceLock::new();

    type WheelTapCallback = unsafe extern "C" fn(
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
            callback: WheelTapCallback,
            user_info: *mut c_void,
        ) -> core_foundation_sys::mach_port::CFMachPortRef;
        fn CGEventCreateScrollWheelEvent2(
            source: core_graphics::sys::CGEventSourceRef,
            units: u32,
            wheel_count: u32,
            wheel_1: i32,
            wheel_2: i32,
            wheel_3: i32,
        ) -> CGEventRef;
        fn CGEventGetDoubleValueField(event: CGEventRef, field: u32) -> f64;
        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    }

    pub fn scroll(
        state: &StoredObservation,
        options: &ScrollOptions,
        previous_pointer: Option<CGPoint>,
        expect_pointer: impl Fn(CGPoint),
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if !(1..=3_000).contains(&options.amount) {
            return Err(EngineError::InvalidInput(
                "amount must be between 1 and 3000".to_string(),
            ));
        }
        let foreground = matches!(options.delivery, KeyDelivery::ForegroundLease);
        let mut scroll_state=state.clone();scroll_state.structural_scroll_target=Some(options.element_id.clone());
        let mut prepared = prepare_pointer_target(
            &scroll_state,
            &options.element_id,
            options.pointer_route,
            options.delivery,
        )?;
        pointer_policy_guard(&prepared,foreground,&[prepared.point])?;
        let session = wheel_session();
        let (delta_x, delta_y) = wheel_deltas(options.direction, options.amount, session.inverted);
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
            .map_err(|()| EngineError::EventCreation)?;
        let mut event = (!foreground)
            .then(|| routed_scroll_event(source.clone(), &prepared, delta_x, delta_y))
            .transpose()?;
        let primer = matches!(prepared.plan.selected, PointerRoute::SkylightPrimer)
            .then(|| prepare_pointer_primer(source.clone(), &prepared))
            .transpose()?;
        let focus_events = prepared
            .synthetic_focus
            .then(|| {
                synthetic_focus_events(
                    CGEventSource::new(CGEventSourceStateID::Private)
                        .map_err(|()| EngineError::EventCreation)?,
                    prepared.app.pid,
                )
            })
            .transpose()?;
        let effect_before = prepare_scroll_effect(&prepared.element, options.direction);
        consume()?;
        revalidate_coordinate_target(state, &prepared)?;
        if foreground {
            refresh_foreground_target(&mut prepared)
                .map_err(|error| EngineError::ForegroundPointerPreparation(error.to_string()))?;
            event = Some(
                routed_scroll_event(source, &prepared, delta_x, delta_y).map_err(|error| {
                    EngineError::ForegroundPointerPreparation(error.to_string())
                })?,
            );
        }
        let mut cursor = previous_pointer
            .map(|previous| PointerCursorLease::new(previous, expect_pointer));
        if let Some(cursor) = cursor.as_mut() {
            cursor.move_to(prepared.point)?;
        }
        let mut synthetic_focus = if let Some((focus_on, focus_off)) = focus_events {
            focus_on.post_to_pid(prepared.app.pid);
            let release = SyntheticFocusRelease::new(focus_off, prepared.app.pid);
            std::thread::sleep(Duration::from_millis(40));
            dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
            Some(release)
        } else {
            None
        };
        if let Some((down, up)) = primer {
            post_pointer_event(&down, prepared.app.pid, prepared.plan.selected);
            post_pointer_event(&up, prepared.app.pid, prepared.plan.selected);
            dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        }
        post_pointer_event(
            &event.expect("scroll event prepared before dispatch"),
            prepared.app.pid,
            prepared.plan.selected,
        );
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        let effect = complete_scroll_effect(
            &prepared,
            options.direction,
            options.amount,
            effect_before,
            &mut checkpoint,
        )?;
        if foreground {
            // Keep the app/cursor lease long enough to receive the session event and expose a
            // cancellation checkpoint. An abort restores both leases; the wheel is never replayed.
            hold_pointer(prepared.app.pid, 150, &mut checkpoint)?;
        }
        if let Some(synthetic_focus) = synthetic_focus.as_mut() {
            synthetic_focus.release();
        }
        let previous_pointer = cursor.as_ref().map(|cursor| cursor.previous);
        let pointer_restored = cursor.map(PointerCursorLease::finish);
        let mut result = action_result(
            prepared.app.clone(),
            &prepared.element_id,
            "CGEventScroll",
            prepared.started,
        );
        result.pointer_route = Some(pointer_route_result(
            &prepared,
            matches!(prepared.plan.selected, PointerRoute::SkylightPrimer),
            None,
            previous_pointer,
            pointer_restored,
        ));
        result.scroll = Some(ScrollResult {
            direction: options.direction,
            amount: options.amount,
            delta_x,
            delta_y,
            wheel_inversion: WheelInversionResult {
                inverted: session.inverted,
                source: session.source,
                natural_scrolling: session.natural_scrolling,
            },
            route: effect.route,
            effect_direction: effect.direction,
            wheel: effect.wheel,
            fallback_applied: effect.fallback_applied,
            fallback_error: effect.fallback_error,
            axis: effect.axis,
        });
        Ok(result)
    }

    fn wheel_deltas(direction: ScrollDirection, amount: u32, inverted: bool) -> (i32, i32) {
        let amount = i32::try_from(amount).expect("validated scroll amount fits i32");
        let toward_end = matches!(direction, ScrollDirection::Down | ScrollDirection::Right);
        let delta = if toward_end == inverted {
            amount
        } else {
            -amount
        };
        match direction {
            ScrollDirection::Up | ScrollDirection::Down => (0, delta),
            ScrollDirection::Left | ScrollDirection::Right => (delta, 0),
        }
    }

    fn wheel_session() -> WheelSession {
        let natural_scrolling = natural_scrolling();
        if let Ok(value) = std::env::var("MACOS_COMPUTER_USE_WHEEL_INVERTED")
            && (value == "0" || value == "1")
        {
            return WheelSession {
                inverted: value == "1",
                source: WheelInversionSource::Override,
                natural_scrolling,
            };
        }
        let calibration = WHEEL_CALIBRATION.get_or_init(|| Mutex::new(None));
        let mut cached = calibration
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((natural, inverted, source)) = *cached
            && natural == natural_scrolling
        {
            return WheelSession {
                inverted,
                source,
                natural_scrolling,
            };
        }
        if let Some(inverted) = measure_wheel_inversion() {
            *cached = Some((
                natural_scrolling,
                inverted,
                WheelInversionSource::Measured,
            ));
            WheelSession {
                inverted,
                source: WheelInversionSource::Measured,
                natural_scrolling,
            }
        } else {
            *cached = Some((
                natural_scrolling,
                natural_scrolling,
                WheelInversionSource::Preference,
            ));
            WheelSession {
                inverted: natural_scrolling,
                source: WheelInversionSource::Preference,
                natural_scrolling,
            }
        }
    }

    fn natural_scrolling() -> bool {
        let key = CFString::new("com.apple.swipescrolldirection");
        let mut valid = 0;
        // SAFETY: key and the global-domain CFString are live for this read; valid points to a
        // writable CoreFoundation Boolean. macOS treats a missing preference as enabled.
        let value = unsafe {
            CFPreferencesGetAppBooleanValue(
                key.as_concrete_TypeRef(),
                kCFPreferencesAnyApplication,
                &raw mut valid,
            )
        };
        if valid == 0 { true } else { value != 0 }
    }

    fn measure_wheel_inversion() -> Option<bool> {
        let (result_tx, result_rx) = std::sync::mpsc::sync_channel(1);
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let thread_stop = stop.clone();
        let thread = std::thread::Builder::new()
            .name("mcu-wheel-calibration".to_string())
            .spawn(move || run_wheel_probe(result_tx, ready_tx, thread_stop))
            .ok()?;
        if ready_rx.recv_timeout(Duration::from_secs(1)).ok() != Some(true) {
            stop.store(true, Ordering::Release);
            let _ = thread.join();
            return None;
        }
        let measured = (|| {
            let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState).ok()?;
            let probe = new_scroll_event(source, ScrollEventUnit::PIXEL, 1, -40, 0, 0).ok()?;
            let pid = i32::try_from(std::process::id()).ok()?;
            probe.set_flags(CGEventFlags::empty());
            probe.post_to_pid(pid);
            result_rx.recv_timeout(Duration::from_millis(500)).ok()
        })();
        if measured.is_some() {
            // A physical session may smooth the probe into a short event train. Do not let its tail
            // contaminate the real target event; the VM emits only the one event.
            std::thread::sleep(Duration::from_millis(750));
        }
        stop.store(true, Ordering::Release);
        let _ = thread.join();
        measured
    }

    fn run_wheel_probe(
        result: std::sync::mpsc::SyncSender<bool>,
        ready: std::sync::mpsc::SyncSender<bool>,
        stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) {
        let context = Box::new(WheelProbeContext { result });
        let context_ptr = (&raw const *context).cast_mut().cast::<c_void>();
        // ScrollWheel is CGEventType 22. A PID-local listen-only tap observes the post-window-server
        // sign (including natural-scroll inversion) without consuming the event.
        let tap = unsafe {
            CGEventTapCreateForPid(
                i32::try_from(std::process::id()).unwrap_or(i32::MAX),
                0,
                1,
                1_u64 << 22,
                wheel_probe_callback,
                context_ptr,
            )
        };
        if tap.is_null() {
            let _ = ready.send(false);
            return;
        }
        let source = unsafe {
            core_foundation_sys::mach_port::CFMachPortCreateRunLoopSource(
                std::ptr::null(),
                tap,
                0,
            )
        };
        if source.is_null() {
            unsafe {
                core_foundation_sys::mach_port::CFMachPortInvalidate(tap);
                core_foundation_sys::base::CFRelease(
                    tap.cast::<c_void>() as core_foundation_sys::base::CFTypeRef,
                );
            }
            let _ = ready.send(false);
            return;
        }
        let run_loop = unsafe { core_foundation_sys::runloop::CFRunLoopGetCurrent() };
        unsafe {
            core_foundation_sys::runloop::CFRunLoopAddSource(
                run_loop,
                source,
                core_foundation_sys::runloop::kCFRunLoopDefaultMode,
            )
        };
        let _ = ready.send(true);
        while !stop.load(Ordering::Acquire) {
            unsafe {
                core_foundation_sys::runloop::CFRunLoopRunInMode(
                    core_foundation_sys::runloop::kCFRunLoopDefaultMode,
                    0.05,
                    0,
                )
            };
        }
        unsafe {
            core_foundation_sys::runloop::CFRunLoopRemoveSource(
                run_loop,
                source,
                core_foundation_sys::runloop::kCFRunLoopDefaultMode,
            );
            core_foundation_sys::mach_port::CFMachPortInvalidate(tap);
            core_foundation_sys::base::CFRelease(
                source.cast::<c_void>() as core_foundation_sys::base::CFTypeRef,
            );
            core_foundation_sys::base::CFRelease(
                tap.cast::<c_void>() as core_foundation_sys::base::CFTypeRef,
            );
        }
    }

    unsafe extern "C" fn wheel_probe_callback(
        _proxy: *const c_void,
        event_type: u32,
        event: CGEventRef,
        user_info: *mut c_void,
    ) -> CGEventRef {
        if event_type != 22 || event.is_null() || user_info.is_null() {
            return event;
        }
        // Point delta axis 1 is AppKit's precise scrollingDeltaY. Fall back to the integral delta
        // when a macOS release reports only that field.
        let point_delta = unsafe { CGEventGetDoubleValueField(event, 96) };
        let delta = if point_delta == 0.0 {
            unsafe { CGEventGetIntegerValueField(event, 11) as f64 }
        } else {
            point_delta
        };
        if delta != 0.0 {
            let context = unsafe { &*user_info.cast::<WheelProbeContext>() };
            let _ = context.result.try_send(delta > 0.0);
        }
        event
    }

    fn routed_scroll_event(
        source: CGEventSource,
        prepared: &PreparedPointerTarget,
        delta_x: i32,
        delta_y: i32,
    ) -> Result<CGEvent, EngineError> {
        let event = new_scroll_event(
            source,
            ScrollEventUnit::PIXEL,
            if delta_x == 0 { 1 } else { 2 },
            delta_y,
            delta_x,
            0,
        )?;
        event.set_flags(CGEventFlags::empty());
        event.set_location(prepared.point);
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
        // Undocumented CoreGraphics window-number field used by the production worker. The public
        // pointer fields and isolated CGEventSetWindowLocation remain the primary routing envelope.
        event.set_integer_value_field(51, i64::from(prepared.window_id));
        let local = CGPoint::new(
            prepared.point.x - prepared.window_bounds.origin.x,
            prepared.point.y - prepared.window_bounds.origin.y,
        );
        let Some(set_location) = set_window_location() else {
            return Err(EngineError::WindowRoutingUnavailable);
        };
        // SAFETY: the CoreGraphics symbol was validated and the event remains alive for the call.
        unsafe { set_location(event.as_ptr(), local) };
        Ok(event)
    }

    fn new_scroll_event(
        source: CGEventSource,
        units: u32,
        wheel_count: u32,
        wheel_1: i32,
        wheel_2: i32,
        wheel_3: i32,
    ) -> Result<CGEvent, EngineError> {
        // SAFETY: the source remains live for the call and the public CoreGraphics create function
        // returns either null or one owned event reference.
        let raw = unsafe {
            CGEventCreateScrollWheelEvent2(
                source.as_ptr(),
                units,
                wheel_count,
                wheel_1,
                wheel_2,
                wheel_3,
            )
        };
        if raw.is_null() {
            Err(EngineError::EventCreation)
        } else {
            // SAFETY: CGEventCreateScrollWheelEvent2 follows the Create Rule.
            Ok(unsafe { CGEvent::from_ptr(raw) })
        }
    }
