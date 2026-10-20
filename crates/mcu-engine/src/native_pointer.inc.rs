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
        consume()?;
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

    fn prepare_pointer_target(
        state: &StoredObservation,
        element_id: &str,
        requested: PointerRouteRequest,
        delivery: KeyDelivery,
    ) -> Result<PreparedPointerTarget, EngineError> {
        let started = Instant::now();
        let target = validated_target(state, element_id)?;
        let observed_frame = target
            .observed
            .frame
            .filter(|frame| frame.width > 0.0 && frame.height > 0.0)
            .ok_or(EngineError::PointerFrameUnavailable)?;
        let point = CGPoint::new(
            observed_frame.x + observed_frame.width / 2.0,
            observed_frame.y + observed_frame.height / 2.0,
        );
        if !point.x.is_finite() || !point.y.is_finite() {
            return Err(EngineError::PointerFrameUnavailable);
        }
        let window = if target.observed.role.as_deref() == Some("AXWindow") {
            target.element.clone()
        } else {
            target
                .element
                .window()
                .or_else(|_| target.element.top_level_ui_element())
                .map_err(|_| EngineError::PointerWindowUnavailable)?
        };
        let window_frame = frame(&window).ok_or(EngineError::PointerWindowUnavailable)?;
        let (window_id, window_bounds) =
            core_graphics_window_any_space(target.app.pid, window_frame)?;
        if matches!(delivery, KeyDelivery::Background) && !window_bounds.contains(&point) {
            return Err(EngineError::PointerOutsideWindow);
        }
        if set_window_location().is_none() {
            return Err(EngineError::WindowRoutingUnavailable);
        }
        let plan = pointer_plan(&target.app, requested, delivery)?;
        let synthetic_focus = matches!(delivery, KeyDelivery::Background)
            && super::focus::frontmost_pid() != Some(target.app.pid);
        Ok(PreparedPointerTarget {
            app: target.app,
            element: target.element,
            window,
            element_id: element_id.to_string(),
            point,
            window_id,
            window_bounds,
            window_frame,
            plan,
            synthetic_focus,
            started,
        })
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
            if let Ok((window_id, window_bounds)) =
                core_graphics_window(prepared.app.pid, prepared.window_frame)
                && window_bounds.contains(&prepared.point)
            {
                prepared.window_id = window_id;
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
