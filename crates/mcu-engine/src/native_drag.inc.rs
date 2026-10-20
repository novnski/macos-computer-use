    pub fn drag(
        state: &StoredObservation,
        options: &DragOptions,
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if !matches!(options.delivery, KeyDelivery::Background) {
            return Err(EngineError::InvalidInput(
                "foreground drag is not available in this checkpoint".to_string(),
            ));
        }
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
        let window = state
            .elements
            .iter()
            .filter(|element| element.role.as_deref() == Some("AXWindow"))
            .filter_map(|element| element.frame.map(|frame| (element.id.as_str(), frame)))
            .find(|(_, frame)| options.points.iter().all(|point| frame_contains(frame, point)))
            .ok_or(EngineError::PointerOutsideWindow)?;
        let mut prepared = prepare_pointer_target(
            state,
            window.0,
            options.pointer_route,
            KeyDelivery::Background,
        )?;
        let path = options
            .points
            .iter()
            .map(|point| CGPoint::new(point.x, point.y))
            .collect::<Vec<_>>();
        if path
            .iter()
            .any(|point| !prepared.window_bounds.contains(point))
        {
            return Err(EngineError::PointerOutsideWindow);
        }
        prepared.point = path[0];
        let points_per_segment = if path.len() == 2 { 20 } else { 10 };
        let steps = drag_steps(&path, points_per_segment);
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let down = routed_mouse_event(
            source.clone(),
            &prepared,
            CGEventType::LeftMouseDown,
            CGMouseButton::Left,
            1,
            path[0],
        )?;
        let up_at_start = routed_mouse_event(
            source.clone(),
            &prepared,
            CGEventType::LeftMouseUp,
            CGMouseButton::Left,
            1,
            path[0],
        )?;
        let events = steps
            .iter()
            .map(|point| {
                Ok((
                    routed_mouse_event(
                        source.clone(),
                        &prepared,
                        CGEventType::LeftMouseDragged,
                        CGMouseButton::Left,
                        0,
                        *point,
                    )?,
                    routed_mouse_event(
                        source.clone(),
                        &prepared,
                        CGEventType::LeftMouseUp,
                        CGMouseButton::Left,
                        1,
                        *point,
                    )?,
                ))
            })
            .collect::<Result<Vec<_>, EngineError>>()?;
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
        let mut release = PointerRelease::new(up_at_start, prepared.app.pid, prepared.plan.selected);
        post_pointer_event(&down, prepared.app.pid, prepared.plan.selected);
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        for (dragged, up) in events {
            release.replace(up);
            post_pointer_event(&dragged, prepared.app.pid, prepared.plan.selected);
            hold_pointer(prepared.app.pid, 10, &mut checkpoint)?;
        }
        release.release();
        dispatched_pointer_checkpoint(prepared.app.pid, &mut checkpoint)?;
        if let Some(synthetic_focus) = synthetic_focus.as_mut() {
            synthetic_focus.release();
        }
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
            None,
            None,
        ));
        result.drag = Some(DragResult {
            input_points: path.len(),
            dispatched_points: steps.len(),
            points_per_segment,
            button_released: true,
        });
        Ok(result)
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
