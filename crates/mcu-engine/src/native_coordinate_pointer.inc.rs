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
    let mut point = CGPoint::new(authority.point[0], authority.point[1]);
    if !point.x.is_finite()
        || !point.y.is_finite()
        || authority.require_visible && !expected.on_screen
    {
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
        if topology_window_id(&window).is_some_and(|id| id != expected.window_id) {
            continue;
        }
        let Ok((window_frame, window_bounds)) =
            pointer_validate_window(state, &window, expected, authority.require_visible)
        else {
            continue;
        };
        matching.push((window.clone(), window_frame, window_bounds));
    }
    if matching.len() != 1 {
        return Err(EngineError::ElementChanged);
    }
    let (window, window_frame, window_bounds) = matching.remove(0);
    if authority.point_is_ax {
        point = CGPoint::new(
            window_bounds.origin.x + point.x - window_frame.x,
            window_bounds.origin.y + point.y - window_frame.y,
        );
    }
    if !window_bounds.contains(&point) {
        return Err(EngineError::PointerOutsideWindow);
    }
    let gate = modal_gate(app.pid);
    let frame = ElementFrame {
        x: window_bounds.origin.x,
        y: window_bounds.origin.y,
        width: window_bounds.size.width,
        height: window_bounds.size.height,
    };
    if !gate.is_empty() && gate.blocks_point((Some(expected.window_id), frame), point.x, point.y) {
        return Err(blocked_by_modal(&app));
    }
    protected_cover(&app, expected.window_id, point.x, point.y)?;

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
    if prepared.plan.gtk {
        gtk_guard_path(prepared.app.pid, prepared.window_id, &[prepared.point])
            .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
    }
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
