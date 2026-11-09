fn drag_outside(index: usize) -> EngineError {
    EngineError::Structured {
        code: "outside_app_window".into(),
        message: "A drag point is outside the observed app window; nothing was sent".into(),
        details: serde_json::json!({"index": index, "outcome": "refused", "replay": false}),
    }
}

pub fn drag(
    state: &StoredObservation,
    options: &DragOptions,
    previous_pointer: Option<CGPoint>,
    expect_pointer: impl Fn(CGPoint),
    consume: impl FnOnce() -> Result<(), EngineError>,
    mut checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    state.require_coordinate_authority()?;
    let foreground = matches!(options.delivery, KeyDelivery::ForegroundLease);
    if !(2..=20).contains(&options.points.len()) {
        return Err(EngineError::InvalidDragPath(
            "points needs 2 to 20 finite screen points".to_string(),
        ));
    }
    if options
        .points
        .iter()
        .any(|point| !point.x.is_finite() || !point.y.is_finite())
    {
        return Err(EngineError::InvalidDragPath(
            "every point must contain finite x and y values".to_string(),
        ));
    }
    let window_id = if state.coordinate_target.is_some() {
        "coordinate".to_string()
    } else {
        let windows = state
            .elements
            .iter()
            .filter(|element| element.role.as_deref() == Some("AXWindow"))
            .filter_map(|element| element.frame.map(|frame| (&element.id, frame)))
            .collect::<Vec<_>>();
        windows.iter()
            .find(|(_, frame)| {
                options
                    .points
                    .iter()
                    .all(|point| frame_contains(frame, point))
            })
            .map(|(id, _)| id.to_string())
            .ok_or_else(|| {
                // Overlapping windows may both contain the start. Report the earliest point
                // outside the candidate that contains the longest valid prefix.
                let index = windows.iter()
                    .filter(|(_, frame)| frame_contains(frame, &options.points[0]))
                    .filter_map(|(_, frame)| options.points.iter().position(|point| !frame_contains(frame, point)))
                    .max()
                    .unwrap_or(0);
                drag_outside(index)
            })?
    };
    let mut prepared =
        prepare_pointer_target(state, &window_id, options.pointer_route, options.delivery)?;
    if !foreground && matches!(prepared.plan.app_kind, PointerAppKind::Chromium) {
        return Err(EngineError::PointerRequiresForeground);
    }
    let mut path = options
        .points
        .iter()
        .map(|point| {
            if state
                .coordinate_target
                .as_ref()
                .is_some_and(|target| !target.point_is_ax)
            {
                CGPoint::new(point.x, point.y)
            } else {
                CGPoint::new(
                    prepared.window_bounds.origin.x + point.x - prepared.window_frame.x,
                    prepared.window_bounds.origin.y + point.y - prepared.window_frame.y,
                )
            }
        })
        .collect::<Vec<_>>();
    if !foreground
        && let Some(index) = path.iter().position(|point| !prepared.window_bounds.contains(point))
    {
        return Err(drag_outside(index));
    }
    pointer_policy_guard(&prepared, foreground, &path)?;
    prepared.point = path[0];
    let points_per_segment = if path.len() == 2 { 20 } else { 10 };
    let mut steps = drag_steps(&path, points_per_segment);
    let source = CGEventSource::new(CGEventSourceStateID::Private)
        .map_err(|()| EngineError::EventCreation)?;
    let mut events = (!foreground)
        .then(|| prepare_drag_events(source.clone(), &prepared, &path, &steps))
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
    let slider_point = CGPoint::new(
        prepared.window_frame.x + path[0].x - prepared.window_bounds.origin.x,
        prepared.window_frame.y + path[0].y - prepared.window_bounds.origin.y,
    );
    let slider_before = prepare_drag_slider(prepared.app.pid, slider_point);
    consume()?;
    revalidate_coordinate_target(state, &prepared)?;
    pointer_policy_guard(&prepared, foreground, &path)
        .map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
    if foreground {
        refresh_foreground_target(&mut prepared)
            .map_err(|error| EngineError::ForegroundPointerPreparation(error.to_string()))?;
        let delta = CGPoint::new(prepared.point.x - path[0].x, prepared.point.y - path[0].y);
        for point in &mut path {
            point.x += delta.x;
            point.y += delta.y;
        }
        steps = drag_steps(&path, points_per_segment);
        if path
            .iter()
            .any(|point| !prepared.window_bounds.contains(point))
        {
            return Err(EngineError::ForegroundPointerPreparation(
                "drag path moved outside the activated window".to_string(),
            ));
        }
        events = Some(
            prepare_drag_events(source, &prepared, &path, &steps)
                .map_err(|error| EngineError::ForegroundPointerPreparation(error.to_string()))?,
        );
    }
    let mut cursor =
        previous_pointer.map(|previous| PointerCursorLease::new(previous, expect_pointer));
    if let Some(cursor) = cursor.as_mut() {
        cursor.move_to(path[0])?;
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
    if let Some((primer_down, primer_up)) = primer {
        post_pointer_event(&primer_down, prepared.app.pid, prepared.plan.selected);
        post_pointer_event(&primer_up, prepared.app.pid, prepared.plan.selected);
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
    }
    let DragEvents {
        down,
        up_at_start,
        dragged,
    } = events.expect("drag events prepared before dispatch");
    let mut release = PointerRelease::new(up_at_start, prepared.app.pid, prepared.plan.selected);
    if foreground {
        release.set_release_delay(Duration::from_millis(50));
    }
    post_pointer_event(&down, prepared.app.pid, prepared.plan.selected);
    dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
    if foreground {
        hold_pointer(prepared.app.pid, 75, &mut checkpoint)?;
    }
    for (point, dragged, up) in dragged {
        if let Some(cursor) = cursor.as_mut() {
            cursor.move_drag_to(point)?;
        }
        release.replace(up);
        post_pointer_event(&dragged, prepared.app.pid, prepared.plan.selected);
        hold_pointer(
            prepared.app.pid,
            if foreground { 30 } else { 10 },
            &mut checkpoint,
        )?;
    }
    release.release();
    dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
    let effect = complete_drag_slider(
        prepared.app.pid,
        path[0],
        *path.last().expect("validated drag path has an endpoint"),
        slider_before,
        &mut checkpoint,
    )?;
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
        "CGEventPointerDrag",
        prepared.started,
    );
    result.pointer_route = Some(pointer_route_result(
        &prepared,
        matches!(prepared.plan.selected, PointerRoute::SkylightPrimer),
        Some(true),
        previous_pointer,
        pointer_restored,
    ));
    result.drag = Some(DragResult {
        input_points: path.len(),
        dispatched_points: steps.len(),
        points_per_segment,
        button_released: true,
        route: effect.route,
        mouse_events_ignored: effect.mouse_events_ignored,
        fallback_applied: effect.fallback_applied,
        fallback_error: effect.fallback_error,
        before_value: effect.before_value,
        after_value: effect.after_value,
    });
    Ok(result)
}

struct DragEvents {
    down: CGEvent,
    up_at_start: CGEvent,
    dragged: Vec<(CGPoint, CGEvent, CGEvent)>,
}

fn prepare_drag_events(
    source: CGEventSource,
    prepared: &PreparedPointerTarget,
    path: &[CGPoint],
    steps: &[CGPoint],
) -> Result<DragEvents, EngineError> {
    let down = routed_mouse_event(
        source.clone(),
        prepared,
        CGEventType::LeftMouseDown,
        CGMouseButton::Left,
        1,
        path[0],
    )?;
    let up_at_start = routed_mouse_event(
        source.clone(),
        prepared,
        CGEventType::LeftMouseUp,
        CGMouseButton::Left,
        1,
        path[0],
    )?;
    let dragged = steps
        .iter()
        .map(|point| {
            Ok((
                *point,
                routed_mouse_event(
                    source.clone(),
                    prepared,
                    CGEventType::LeftMouseDragged,
                    CGMouseButton::Left,
                    0,
                    *point,
                )?,
                routed_mouse_event(
                    source.clone(),
                    prepared,
                    CGEventType::LeftMouseUp,
                    CGMouseButton::Left,
                    1,
                    *point,
                )?,
            ))
        })
        .collect::<Result<Vec<_>, EngineError>>()?;
    Ok(DragEvents {
        down,
        up_at_start,
        dragged,
    })
}

fn drag_steps(path: &[CGPoint], points_per_segment: usize) -> Vec<CGPoint> {
    let mut steps = Vec::new();
    for pair in path.windows(2) {
        let from = pair[0];
        let to = pair[1];
        if from.x == to.x && from.y == to.y {
            continue;
        }
        for step in 1..=points_per_segment {
            let progress = step as f64 / points_per_segment as f64;
            steps.push(CGPoint::new(
                from.x + (to.x - from.x) * progress,
                from.y + (to.y - from.y) * progress,
            ));
        }
    }
    steps
}

fn frame_contains(frame: &ElementFrame, point: &PointerPoint) -> bool {
    point.x >= frame.x
        && point.y >= frame.y
        && point.x <= frame.x + frame.width
        && point.y <= frame.y + frame.height
}
