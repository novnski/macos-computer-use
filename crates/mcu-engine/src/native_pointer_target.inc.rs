fn prepare_pointer_target(
    state: &StoredObservation,
    element_id: &str,
    requested: PointerRouteRequest,
    delivery: KeyDelivery,
) -> Result<PreparedPointerTarget, EngineError> {
    if let Some(authority) = state.coordinate_target.as_ref() {
        return prepare_coordinate_pointer(state, authority, element_id, requested, delivery);
    }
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
    let (window_id, window_bounds) = core_graphics_window_any_space(target.app.pid, window_frame)?;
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
        modifiers: pointer_modifier_flags(state, &target.app, delivery),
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
