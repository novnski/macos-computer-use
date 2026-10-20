    struct DragSliderTarget {
        element: AXUIElement,
        value: f64,
        minimum: f64,
        maximum: f64,
        frame: ElementFrame,
        vertical: bool,
        settable: bool,
    }

    struct DragEffectOutcome {
        route: DragDeliveryRoute,
        mouse_events_ignored: bool,
        fallback_applied: bool,
        fallback_error: Option<String>,
        before_value: Option<f64>,
        after_value: Option<f64>,
    }

    fn prepare_drag_slider(pid: i32, point: CGPoint) -> Option<DragSliderTarget> {
        let element = slider_at_position(pid, point)?;
        let value = ax_number_value(&element)?;
        let minimum = ax_named_number(&element, kAXMinValueAttribute)?;
        let maximum = ax_named_number(&element, kAXMaxValueAttribute)?;
        let frame = frame(&element)?;
        if maximum <= minimum || frame.width <= 0.0 || frame.height <= 0.0 {
            return None;
        }
        let settable = element
            .is_settable(&AXAttribute::value())
            .unwrap_or(false);
        let vertical = ax_named_string(&element, kAXOrientationAttribute)
            .is_some_and(|value| value == kAXVerticalOrientationValue);
        Some(DragSliderTarget {
            element,
            value,
            minimum,
            maximum,
            frame,
            vertical,
            settable,
        })
    }

    fn complete_drag_slider(
        pid: i32,
        start: CGPoint,
        endpoint: CGPoint,
        before: Option<DragSliderTarget>,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<DragEffectOutcome, EngineError> {
        let Some(before) = before else {
            return Ok(mouse_drag_effect(None, None, false, None));
        };
        let after = settle_slider_value(
            &before.element,
            before.value,
            pid,
            Duration::from_millis(300),
            checkpoint,
        )?;
        if after.is_some_and(|value| (value - before.value).abs() > 0.000_001) {
            return Ok(mouse_drag_effect(
                Some(before.value),
                after,
                false,
                None,
            ));
        }
        if !before.settable {
            return Ok(mouse_drag_effect(
                Some(before.value),
                after,
                true,
                None,
            ));
        }
        let Some(current) = slider_at_position(pid, start) else {
            return Ok(mouse_drag_effect(
                Some(before.value),
                after,
                true,
                Some("slider_changed".to_string()),
            ));
        };
        if !same_ax_element(&before.element, &current)
            || !current
                .is_settable(&AXAttribute::value())
                .unwrap_or(false)
        {
            return Ok(mouse_drag_effect(
                Some(before.value),
                after,
                true,
                Some("slider_changed".to_string()),
            ));
        }
        let fraction = if before.vertical {
            ((before.frame.y + before.frame.height - endpoint.y) / before.frame.height)
                .clamp(0.0, 1.0)
        } else {
            ((endpoint.x - before.frame.x) / before.frame.width).clamp(0.0, 1.0)
        };
        let target = before.minimum + fraction * (before.maximum - before.minimum);
        dispatched_pointer_checkpoint(pid, checkpoint)?;
        let set_error = current
            .set_attribute(
                &AXAttribute::value(),
                CFNumber::from(target).into_CFType(),
            )
            .err()
            .map(|error| error.to_string());
        dispatched_pointer_checkpoint(pid, checkpoint)?;
        let moved = settle_slider_value(
            &current,
            before.value,
            pid,
            Duration::from_millis(600),
            checkpoint,
        )?;
        if !moved.is_some_and(|value| (value - target).abs() <= 0.000_1) {
            let message = set_error.unwrap_or_else(|| {
                "slider value did not reach the endpoint-derived target".to_string()
            });
            return Err(EngineError::AccessibilityActionOutcomeUnknown(format!(
                "drag slider repair was not verified: {message}"
            )));
        }
        Ok(DragEffectOutcome {
            route: DragDeliveryRoute::SliderValue,
            mouse_events_ignored: true,
            fallback_applied: true,
            fallback_error: set_error,
            before_value: Some(before.value),
            after_value: moved,
        })
    }

    fn slider_at_position(pid: i32, point: CGPoint) -> Option<AXUIElement> {
        let app = AXUIElement::application(pid);
        let mut raw: AXUIElementRef = std::ptr::null_mut();
        let code = unsafe {
            AXUIElementCopyElementAtPosition(
                app.as_concrete_TypeRef(),
                point.x as f32,
                point.y as f32,
                &raw mut raw,
            )
        };
        if code != 0 || raw.is_null() {
            return None;
        }
        let mut current = unsafe { AXUIElement::wrap_under_create_rule(raw) };
        for _ in 0..4 {
            if current
                .role()
                .ok()
                .is_some_and(|role| role == "AXSlider")
            {
                return Some(current);
            }
            current = current.parent().ok()?;
        }
        None
    }

    fn settle_slider_value(
        slider: &AXUIElement,
        initial: f64,
        pid: i32,
        timeout: Duration,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<Option<f64>, EngineError> {
        let deadline = Instant::now() + timeout;
        let mut last = ax_number_value(slider);
        let mut quiet_since = Instant::now();
        loop {
            let changed = last.is_some_and(|value| (value - initial).abs() > 0.000_001);
            let quiet_for = quiet_since.elapsed();
            if (changed && quiet_for >= Duration::from_millis(90))
                || (!changed && quiet_for >= Duration::from_millis(150))
                || Instant::now() >= deadline
            {
                return Ok(last);
            }
            dispatched_pointer_checkpoint(pid, checkpoint)?;
            std::thread::sleep(Duration::from_millis(30));
            let next = ax_number_value(slider);
            if scroll_value_changed(last, next) {
                quiet_since = Instant::now();
            }
            last = next;
        }
    }

    fn ax_named_number(element: &AXUIElement, name: &'static str) -> Option<f64> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        element
            .attribute(&attribute)
            .ok()?
            .downcast::<CFNumber>()?
            .to_f64()
    }

    fn ax_named_string(element: &AXUIElement, name: &'static str) -> Option<String> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        element
            .attribute(&attribute)
            .ok()?
            .downcast::<CFString>()
            .map(|value| value.to_string())
    }

    fn mouse_drag_effect(
        before: Option<f64>,
        after: Option<f64>,
        ignored: bool,
        error: Option<String>,
    ) -> DragEffectOutcome {
        DragEffectOutcome {
            route: DragDeliveryRoute::MouseEvents,
            mouse_events_ignored: ignored,
            fallback_applied: false,
            fallback_error: error,
            before_value: before,
            after_value: after,
        }
    }
