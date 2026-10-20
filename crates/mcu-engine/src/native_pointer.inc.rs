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
        element_id: String,
        point: CGPoint,
        window_id: u32,
        window_bounds: CGRect,
        plan: PointerPlan,
        synthetic_focus: bool,
        started: Instant,
    }

    struct PointerRelease {
        event: Option<CGEvent>,
        pid: i32,
        route: PointerRoute,
        released: bool,
    }

    struct SyntheticFocusRelease {
        event: Option<CGEvent>,
        pid: i32,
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
            }
        }

        fn release(&mut self) {
            if let Some(event) = self.event.take() {
                post_pointer_event(&event, self.pid, self.route);
                self.released = true;
            }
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
        let prepared = prepare_pointer_target(
            state,
            &options.element_id,
            options.pointer_route,
        )?;
        let (down_type, up_type, button) = button_types(options.button);
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let mut pairs = Vec::with_capacity(usize::from(options.count));
        for count in 1..=options.count {
            let down = routed_mouse_event(
                source.clone(),
                &prepared,
                down_type,
                button,
                i64::from(count),
                prepared.point,
            )?;
            let up = routed_mouse_event(
                source.clone(),
                &prepared,
                up_type,
                button,
                i64::from(count),
                prepared.point,
            )?;
            pairs.push((down, up));
        }
        let primer = matches!(prepared.plan.selected, PointerRoute::SkylightPrimer)
            .then(|| prepare_pointer_primer(source, &prepared))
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
            50
        } else {
            options.duration_ms
        };
        for (down, up) in pairs {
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
        if let Some(synthetic_focus) = synthetic_focus.as_mut() {
            synthetic_focus.release();
        }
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
        ));
        Ok(result)
    }

    pub fn move_pointer(
        state: &StoredObservation,
        options: &MovePointerOptions,
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        let prepared = prepare_pointer_target(
            state,
            &options.element_id,
            options.pointer_route,
        )?;
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let event = routed_mouse_event(
            source,
            &prepared,
            CGEventType::MouseMoved,
            CGMouseButton::Left,
            0,
            prepared.point,
        )?;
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
        let mut synthetic_focus = if let Some((focus_on, focus_off)) = focus_events {
            focus_on.post_to_pid(prepared.app.pid);
            let release = SyntheticFocusRelease::new(focus_off, prepared.app.pid);
            std::thread::sleep(Duration::from_millis(40));
            dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
            Some(release)
        } else {
            None
        };
        post_pointer_event(&event, prepared.app.pid, prepared.plan.selected);
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        if let Some(synthetic_focus) = synthetic_focus.as_mut() {
            synthetic_focus.release();
        }
        let mut result = action_result(
            prepared.app.clone(),
            &prepared.element_id,
            "CGEventPointerMove",
            prepared.started,
        );
        result.pointer_route = Some(pointer_route_result(&prepared, false, None));
        Ok(result)
    }

    fn prepare_pointer_target(
        state: &StoredObservation,
        element_id: &str,
        requested: PointerRouteRequest,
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
        let window = target
            .element
            .window()
            .or_else(|_| target.element.top_level_ui_element())
            .map_err(|_| EngineError::PointerWindowUnavailable)?;
        let window_frame = frame(&window).ok_or(EngineError::PointerWindowUnavailable)?;
        let (window_id, window_bounds) = core_graphics_window(target.app.pid, window_frame)?;
        if !window_bounds.contains(&point) {
            return Err(EngineError::PointerOutsideWindow);
        }
        if set_window_location().is_none() {
            return Err(EngineError::WindowRoutingUnavailable);
        }
        let plan = pointer_plan(&target.app, requested)?;
        let synthetic_focus = super::focus::frontmost_pid() != Some(target.app.pid);
        Ok(PreparedPointerTarget {
            app: target.app,
            element_id: element_id.to_string(),
            point,
            window_id,
            window_bounds,
            plan,
            synthetic_focus,
            started,
        })
    }
