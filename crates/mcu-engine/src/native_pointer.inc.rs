    use core_graphics::sys::CGEventRef;
    use std::sync::atomic::{AtomicI64, Ordering};
    type PostPointerToPid = unsafe extern "C" fn(i32, CGEventRef);
    type SetWindowLocation = unsafe extern "C" fn(CGEventRef, CGPoint);

    struct SkyLightPointer {
        post: PostPointerToPid,
        aliases_core_graphics: bool,
    }
    static SKYLIGHT_POINTER: OnceLock<Option<SkyLightPointer>> = OnceLock::new();
    static SET_WINDOW_LOCATION: OnceLock<Option<SetWindowLocation>> = OnceLock::new();
    static POINTER_EVENT_NUMBER: AtomicI64 = AtomicI64::new(1);

    #[derive(Clone, Copy)]
    struct PointerPlan {
        requested: PointerRouteRequest,
        selected: PointerRoute,
        app_kind: PointerAppKind,
        global_pointer:bool,
        gtk:bool,
        skylight_available: bool,
        skylight_aliases_core_graphics: bool,
    }

    struct PreparedPointerTarget {
        app: RunningApplication,
        element: AXUIElement,
        window: AXUIElement,
        element_id: String,
        point: CGPoint,
        window_id: u32,
        window_bounds: CGRect,
        window_frame: ElementFrame,
        plan: PointerPlan,
        synthetic_focus: bool,
        modifiers: CGEventFlags,
        started: Instant,
    }

    struct PointerRelease {
        event: Option<CGEvent>,
        pid: i32,
        route: PointerRoute,
        released: bool,
        release_delay: Duration,
    }

    struct SyntheticFocusRelease {
        event: Option<CGEvent>,
        pid: i32,
    }

    struct PointerCursorLease<F: Fn(CGPoint)> {
        previous: CGPoint,
        moved: bool,
        finished: bool,
        expect_pointer: F,
    }

    impl<F: Fn(CGPoint)> PointerCursorLease<F> {
        fn new(previous: CGPoint, expect_pointer: F) -> Self {
            Self {
                previous,
                moved: false,
                finished: false,
                expect_pointer,
            }
        }

        fn move_to(&mut self, point: CGPoint) -> Result<(), EngineError> {
            (self.expect_pointer)(point);
            CGDisplay::warp_mouse_cursor_position(point)
                .map_err(EngineError::PointerWarpFailed)?;
            self.moved = true;
            CGDisplay::associate_mouse_and_mouse_cursor_position(true)
                .map_err(EngineError::PointerWarpFailed)?;
            if wait_for_pointer(point, Duration::from_millis(500)) {
                std::thread::sleep(Duration::from_millis(50));
                Ok(())
            } else {
                Err(EngineError::PointerWarpFailed(-1))
            }
        }

        fn move_drag_to(&mut self, point: CGPoint) -> Result<(), EngineError> {
            (self.expect_pointer)(point);
            CGDisplay::warp_mouse_cursor_position(point)
                .map_err(EngineError::PointerWarpFailed)?;
            self.moved = true;
            CGDisplay::associate_mouse_and_mouse_cursor_position(true)
                .map_err(EngineError::PointerWarpFailed)?;
            wait_for_pointer(point, Duration::from_millis(100))
                .then_some(())
                .ok_or(EngineError::PointerWarpFailed(-1))
        }

        fn finish(mut self) -> bool {
            let restored = self.restore();
            self.finished = true;
            restored
        }

        fn restore(&self) -> bool {
            if !self.moved {
                return true;
            }
            (self.expect_pointer)(self.previous);
            if CGDisplay::warp_mouse_cursor_position(self.previous).is_err()
                || CGDisplay::associate_mouse_and_mouse_cursor_position(true).is_err()
            {
                return false;
            }
            wait_for_pointer(self.previous, Duration::from_millis(500))
        }
    }

    impl<F: Fn(CGPoint)> Drop for PointerCursorLease<F> {
        fn drop(&mut self) {
            if !self.finished {
                let _ = self.restore();
            }
        }
    }

    impl SyntheticFocusRelease {
        fn new(event: CGEvent, pid: i32) -> Self {
            Self {
                event: Some(event),
                pid,
            }
        }

        fn release(&mut self) {
            if let Some(event) = self.event.take() {
                event.post_to_pid(self.pid);
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    }

    impl Drop for SyntheticFocusRelease {
        fn drop(&mut self) {
            self.release();
        }
    }

    impl PointerRelease {
        fn new(event: CGEvent, pid: i32, route: PointerRoute) -> Self {
            Self {
                event: Some(event),
                pid,
                route,
                released: false,
                release_delay: Duration::ZERO,
            }
        }

        fn set_release_delay(&mut self, delay: Duration) {
            self.release_delay = delay;
        }

        fn release(&mut self) {
            if let Some(event) = self.event.take() {
                post_pointer_event(&event, self.pid, self.route);
                self.released = true;
                if !self.release_delay.is_zero() {
                    std::thread::sleep(self.release_delay);
                }
            }
        }

        fn replace(&mut self, event: CGEvent) {
            self.event = Some(event);
            self.released = false;
        }
    }

    impl Drop for PointerRelease {
        fn drop(&mut self) {
            self.release();
        }
    }

    pub fn click(
        state: &StoredObservation,
        options: &ClickOptions,
        previous_pointer: Option<CGPoint>,
        expect_pointer: impl Fn(CGPoint),
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if !(1..=3).contains(&options.count) {
            return Err(EngineError::InvalidInput(
                "count must be between 1 and 3".to_string(),
            ));
        }
        if options.duration_ms > 120_000 {
            return Err(EngineError::InvalidInput(
                "duration_ms exceeds 120000".to_string(),
            ));
        }
        let foreground = matches!(options.delivery, KeyDelivery::ForegroundLease);
        let mut prepared = prepare_pointer_target(
            state,
            &options.element_id,
            options.pointer_route,
            options.delivery,
        )?;
        pointer_policy_guard(&prepared,foreground,&[prepared.point])?;
        let mut consume=Some(consume);
        if let Some(row)=prepare_background_row(state,&prepared,options)? {
            (consume.take().ok_or(EngineError::StaleObservation)?)()?;
            revalidate_coordinate_target(state,&prepared)?;
            select_background_row(&row,&mut checkpoint)?;
            return Ok(action_result(prepared.app.clone(),&prepared.element_id,"AXSelectBackgroundRow",prepared.started));
        }
        let (held_down,held_up,held_flags)=prepare_click_modifiers(state,options.delivery)?;
        prepared.modifiers|=held_flags;
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let mut pairs = (!foreground)
            .then(|| prepare_click_pairs(source.clone(), &prepared, options))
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
        (consume.take().ok_or(EngineError::StaleObservation)?)()?;
        revalidate_coordinate_target(state, &prepared)?;
        if foreground {
            refresh_foreground_target(&mut prepared)
                .map_err(|error| EngineError::ForegroundPointerPreparation(error.to_string()))?;
            pairs = Some(
                prepare_click_pairs(source, &prepared, options).map_err(|error| {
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
            post_pointer_event(
                &down,
                prepared.app.pid,
                prepared.plan.selected,
            );
            post_pointer_event(&up, prepared.app.pid, prepared.plan.selected);
            dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        }
        let hold_ms = if options.duration_ms == 0 {
            if matches!(options.delivery, KeyDelivery::ForegroundLease) {
                150
            } else {
                50
            }
        } else {
            options.duration_ms
        };
        let mut held_release=KeyRelease::new(prepared.app.pid,options.delivery,held_up);
        for event in held_down {post_key_event(&event,prepared.app.pid,options.delivery);}
        dispatched_pointer_checkpoint(prepared.app.pid,&mut checkpoint)?;
        for (down, up) in pairs.expect("pointer events prepared before dispatch") {
            let mut release = PointerRelease::new(
                up,
                prepared.app.pid,
                prepared.plan.selected,
            );
            post_pointer_event(&down, prepared.app.pid, prepared.plan.selected);
            hold_pointer(prepared.app.pid, hold_ms, &mut checkpoint)?;
            release.release();
            dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        }
        held_release.release();
        if foreground {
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
            "CGEventPointerClick",
            prepared.started,
        );
        result.pointer_route = Some(pointer_route_result(
            &prepared,
            matches!(prepared.plan.selected, PointerRoute::SkylightPrimer),
            Some(true),
            previous_pointer,
            pointer_restored,
        ));
        Ok(result)
    }

    pub fn move_pointer(
        state: &StoredObservation,
        options: &MovePointerOptions,
        previous_pointer: Option<CGPoint>,
        expect_pointer: impl Fn(CGPoint),
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if options.duration_ms > 10_000 {
            return Err(EngineError::InvalidInput(
                "duration_ms exceeds 10000".to_string(),
            ));
        }
        let foreground = matches!(options.delivery, KeyDelivery::ForegroundLease);
        let mut prepared = prepare_pointer_target(
            state,
            &options.element_id,
            options.pointer_route,
            options.delivery,
        )?;
        pointer_window_bounds(prepared.app.pid,prepared.window_id,true).map_err(|_|EngineError::Remote{code:"hover_window_not_visible".into(),message:"Hover needs an on-screen non-minimized window".into(),outcome:mcu_protocol::Outcome::Refused})?;
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let mut event = (!foreground)
            .then(|| prepare_move_event(source.clone(), &prepared))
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
        consume()?;
        revalidate_coordinate_target(state, &prepared)?;
        if foreground {
            refresh_foreground_target(&mut prepared)
                .map_err(|error| EngineError::ForegroundPointerPreparation(error.to_string()))?;
            event = Some(prepare_move_event(source, &prepared).map_err(|error| {
                EngineError::ForegroundPointerPreparation(error.to_string())
            })?);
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
        post_pointer_event(
            &event.expect("pointer event prepared before dispatch"),
            prepared.app.pid,
            prepared.plan.selected,
        );
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        if options.duration_ms > 0 {
            hold_pointer(prepared.app.pid, options.duration_ms, &mut checkpoint)?;
        }
        if let Some(synthetic_focus) = synthetic_focus.as_mut() {
            synthetic_focus.release();
        }
        let previous_pointer = cursor.as_ref().map(|cursor| cursor.previous);
        let pointer_restored = cursor.map(PointerCursorLease::finish);
        let mut result = action_result(
            prepared.app.clone(),
            &prepared.element_id,
            "CGEventPointerMove",
            prepared.started,
        );
        result.pointer_route = Some(pointer_route_result(
            &prepared,
            false,
            None,
            previous_pointer,
            pointer_restored,
        ));
        Ok(result)
    }

    fn prepare_click_pairs(
        source: CGEventSource,
        prepared: &PreparedPointerTarget,
        options: &ClickOptions,
    ) -> Result<Vec<(CGEvent, CGEvent)>, EngineError> {
        let (down_type, up_type, button) = button_types(options.button);
        let mut pairs = Vec::with_capacity(usize::from(options.count));
        for count in 1..=options.count {
            let down = routed_mouse_event(
                source.clone(),
                prepared,
                down_type,
                button,
                i64::from(count),
                prepared.point,
            )?;
            let up = routed_mouse_event(
                source.clone(),
                prepared,
                up_type,
                button,
                i64::from(count),
                prepared.point,
            )?;
            pairs.push((down, up));
        }
        Ok(pairs)
    }

    fn prepare_move_event(
        source: CGEventSource,
        prepared: &PreparedPointerTarget,
    ) -> Result<CGEvent, EngineError> {
        routed_mouse_event(
            source,
            prepared,
            CGEventType::MouseMoved,
            CGMouseButton::Left,
            0,
            prepared.point,
        )
    }

    fn refresh_foreground_target(
        prepared: &mut PreparedPointerTarget,
    ) -> Result<(), EngineError> {
        if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(
            prepared.app.pid,
        ) {
            app.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
        }
        let _ = prepared.window.set_main(true);
        let _ = prepared
            .window
            .perform_action(&CFString::from_static_string("AXRaise"));
        let root = AXUIElement::application(prepared.app.pid);
        let _ = root.set_frontmost(true);
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Ok(window_bounds) =
                pointer_window_bounds(prepared.app.pid, prepared.window_id,true)
                && same_frame(frame(&prepared.window),Some(prepared.window_frame))
            {
                let local=CGPoint::new(prepared.point.x-prepared.window_bounds.origin.x,prepared.point.y-prepared.window_bounds.origin.y);
                prepared.point=CGPoint::new(window_bounds.origin.x+local.x,window_bounds.origin.y+local.y);
                prepared.window_bounds = window_bounds;
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(EngineError::WindowNotFound);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    pub(super) fn hardware_pointer_location() -> Result<CGPoint, EngineError> {
        let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
            .map_err(|()| EngineError::PointerPositionUnavailable)?;
        let event = CGEvent::new(source).map_err(|()| EngineError::PointerPositionUnavailable)?;
        let point = event.location();
        (point.x.is_finite() && point.y.is_finite())
            .then_some(point)
            .ok_or(EngineError::PointerPositionUnavailable)
    }

    fn wait_for_pointer(expected: CGPoint, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if hardware_pointer_location().is_ok_and(|current| {
                (current.x - expected.x).abs() <= 1.0
                    && (current.y - expected.y).abs() <= 1.0
            }) {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
