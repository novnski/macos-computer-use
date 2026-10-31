fn prepare_coordinate_pointer(
    state: &StoredObservation,
    authority: &super::compatibility_input::CoordinateAuthority,
    element_id: &str,
    requested: PointerRouteRequest,
    delivery: KeyDelivery,
) -> Result<PreparedPointerTarget, EngineError> {
    if !permissions().accessibility {
        return Err(EngineError::AccessibilityNotAllowed);
    }
    let app = resolve_target(&AppTarget::Pid { pid: state.app.pid })?;
    if app.name != state.app.name || app.bundle_id != state.app.bundle_id {
        return Err(EngineError::ElementChanged);
    }
    let expected = &authority.window;
    let point = CGPoint::new(authority.point[0], authority.point[1]);
    if !point.x.is_finite() || !point.y.is_finite() || !expected.on_screen {
        return Err(EngineError::PointerOutsideWindow);
    }
    let root = AXUIElement::application(app.pid);
    root.set_messaging_timeout(0.5)
        .map_err(|_| EngineError::PointerWindowUnavailable)?;
    let windows = root
        .windows()
        .map_err(|_| EngineError::PointerWindowUnavailable)?;
    if windows.len() > 64 {
        return Err(EngineError::PointerWindowUnavailable);
    }
    let mut matching = Vec::new();
    for window in windows.iter() {
        window
            .set_messaging_timeout(0.2)
            .map_err(|_| EngineError::PointerWindowUnavailable)?;
        let Some(window_frame) = frame(&window) else {
            continue;
        };
        let expected_frame = ElementFrame {
            x: expected.bounds.x,
            y: expected.bounds.y,
            width: expected.bounds.width,
            height: expected.bounds.height,
        };
        if !same_frame(Some(window_frame), Some(expected_frame)) {
            continue;
        }
        if window
            .title()
            .map(|title| title.to_string())
            .unwrap_or_default()
            != expected.title
        {
            continue;
        }
        let minimized = window
            .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                "AXMinimized",
            )))
            .ok()
            .and_then(|value| value.downcast::<CFBoolean>())
            .map(bool::from);
        if minimized == Some(true) {
            continue;
        }
        let (window_id, window_bounds) = core_graphics_window(app.pid, window_frame)?;
        if window_id != expected.window_id || !window_bounds.contains(&point) {
            continue;
        }
        matching.push((window.clone(), window_frame, window_bounds));
    }
    if matching.len() != 1 {
        return Err(EngineError::ElementChanged);
    }
    let (window, window_frame, window_bounds) = matching.remove(0);
    if set_window_location().is_none() {
        return Err(EngineError::WindowRoutingUnavailable);
    }
    let plan = pointer_plan(&app, requested, delivery)?;
    let synthetic_focus = matches!(delivery, KeyDelivery::Background)
        && super::focus::frontmost_pid() != Some(app.pid);
    Ok(PreparedPointerTarget {
        modifiers: pointer_modifier_flags(state, &app, delivery),
        app,
        element: window.clone(),
        window,
        element_id: element_id.into(),
        point,
        window_id: expected.window_id,
        window_bounds,
        window_frame,
        plan,
        synthetic_focus,
        started: Instant::now(),
    })
}

fn revalidate_coordinate_target(
    state: &StoredObservation,
    prepared: &PreparedPointerTarget,
) -> Result<(), EngineError> {
    if let Some(authority) = state.coordinate_target.as_ref() {
        let current = prepare_coordinate_pointer(
            state,
            authority,
            &prepared.element_id,
            prepared.plan.requested,
            match prepared.plan.selected {
                PointerRoute::ForegroundSession => KeyDelivery::ForegroundLease,
                _ => KeyDelivery::Background,
            },
        )
        .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
        if current.window_id != prepared.window_id
            || current.point.x != prepared.point.x
            || current.point.y != prepared.point.y
            || !same_frame(Some(current.window_frame), Some(prepared.window_frame))
        {
            return Err(EngineError::PhysicalInputInterrupted(
                "coordinate_window_changed".into(),
            ));
        }
    }
    Ok(())
}
