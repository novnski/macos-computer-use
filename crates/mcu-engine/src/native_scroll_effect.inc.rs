    struct ScrollEffectTarget {
        area: AXUIElement,
        axis: ScrollAxisState,
    }

    #[derive(Clone)]
    struct ScrollAxisState {
        bar: Option<AXUIElement>,
        value: Option<f64>,
        settable: bool,
        range: Option<f64>,
    }

    struct ScrollEffectOutcome {
        route: ScrollDeliveryRoute,
        direction: ScrollEffectDirection,
        wheel: Option<ScrollFallbackReason>,
        fallback_applied: bool,
        fallback_error: Option<String>,
        axis: ScrollAxisResult,
    }

    fn prepare_scroll_effect(
        element: &AXUIElement,
        direction: ScrollDirection,
    ) -> Option<ScrollEffectTarget> {
        let area = enclosing_scroll_area(element)?;
        let axis = read_scroll_axis(&area, direction);
        Some(ScrollEffectTarget { area, axis })
    }

    fn complete_scroll_effect(
        prepared: &PreparedPointerTarget,
        direction: ScrollDirection,
        amount: u32,
        before: Option<ScrollEffectTarget>,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ScrollEffectOutcome, EngineError> {
        let Some(before) = before else {
            return Ok(unverified_scroll_effect());
        };
        if before.axis.value.is_none() {
            return Ok(ScrollEffectOutcome {
                route: ScrollDeliveryRoute::WheelEvent,
                direction: ScrollEffectDirection::Unverified,
                wheel: None,
                fallback_applied: false,
                fallback_error: None,
                axis: axis_result(&before.axis, &before.axis),
            });
        }
        let after = settle_scroll_axis(
            &before.area,
            direction,
            &before.axis,
            prepared.app.pid,
            Duration::from_millis(500),
            checkpoint,
        )?;
        let wheel_direction = scroll_effect_direction(direction, &before.axis, &after);
        let reason = match wheel_direction {
            ScrollEffectDirection::None => Some(ScrollFallbackReason::Ignored),
            ScrollEffectDirection::Opposite => Some(ScrollFallbackReason::Opposite),
            ScrollEffectDirection::Requested | ScrollEffectDirection::Unverified => None,
        };
        let Some(reason) = reason else {
            return Ok(ScrollEffectOutcome {
                route: ScrollDeliveryRoute::WheelEvent,
                direction: wheel_direction,
                wheel: None,
                fallback_applied: false,
                fallback_error: None,
                axis: axis_result(&before.axis, &after),
            });
        };
        if !before.axis.settable || before.axis.bar.is_none() {
            return Ok(ScrollEffectOutcome {
                route: ScrollDeliveryRoute::WheelEvent,
                direction: wheel_direction,
                wheel: None,
                fallback_applied: false,
                fallback_error: None,
                axis: axis_result(&before.axis, &after),
            });
        }
        let rest = if matches!(reason, ScrollFallbackReason::Opposite) {
            settle_scroll_axis(
                &before.area,
                direction,
                &after,
                prepared.app.pid,
                Duration::from_millis(600),
                checkpoint,
            )?
        } else {
            after
        };
        let Some(current_area) = enclosing_scroll_area(&prepared.element) else {
            return Ok(fallback_target_changed(&before.axis, &rest, wheel_direction));
        };
        if !same_ax_element(&before.area, &current_area) {
            return Ok(fallback_target_changed(&before.axis, &rest, wheel_direction));
        }
        let current = read_scroll_axis(&current_area, direction);
        if !same_optional_ax_element(before.axis.bar.as_ref(), current.bar.as_ref())
            || !current.settable
        {
            return Ok(fallback_target_changed(&before.axis, &rest, wheel_direction));
        }
        dispatched_pointer_checkpoint(prepared.app.pid, checkpoint)?;
        let toward_end = matches!(direction, ScrollDirection::Down | ScrollDirection::Right);
        let denominator = before.axis.range.filter(|range| *range > 0.0).unwrap_or(1_000.0);
        let normalized = f64::from(amount) / denominator;
        let target = (before.axis.value.unwrap_or(0.0)
            + if toward_end { normalized } else { -normalized })
        .clamp(0.0, 1.0);
        let bar = current.bar.expect("settable current scroll axis retains its bar");
        let set_error = bar
            .set_attribute(
            &AXAttribute::value(),
            CFNumber::from(target).into_CFType(),
            )
            .err()
            .map(|error| error.to_string());
        dispatched_pointer_checkpoint(prepared.app.pid, checkpoint)?;
        let moved = settle_scroll_axis(
            &before.area,
            direction,
            &rest,
            prepared.app.pid,
            Duration::from_millis(600),
            checkpoint,
        )?;
        let moved_direction = scroll_effect_direction(direction, &before.axis, &moved);
        if let Some(error) = set_error.as_deref()
            && !matches!(moved_direction, ScrollEffectDirection::Requested)
        {
            return Err(EngineError::AccessibilityActionOutcomeUnknown(format!(
                "scroll bar set failed: {error}"
            )));
        }
        Ok(ScrollEffectOutcome {
            route: ScrollDeliveryRoute::ScrollBar,
            direction: moved_direction,
            wheel: Some(reason),
            fallback_applied: true,
            fallback_error: set_error,
            axis: axis_result(&before.axis, &moved),
        })
    }

    fn enclosing_scroll_area(element: &AXUIElement) -> Option<AXUIElement> {
        let mut current = Some(element.clone());
        for _ in 0..40 {
            let item = current?;
            if item.role().ok().is_some_and(|role| role == kAXScrollAreaRole) {
                return Some(item);
            }
            current = item.parent().ok();
        }
        None
    }

    fn read_scroll_axis(area: &AXUIElement, direction: ScrollDirection) -> ScrollAxisState {
        let vertical = matches!(direction, ScrollDirection::Up | ScrollDirection::Down);
        let name = if vertical {
            kAXVerticalScrollBarAttribute
        } else {
            kAXHorizontalScrollBarAttribute
        };
        let bar = ax_element_attribute(area, name);
        let value = bar.as_ref().and_then(ax_number_value);
        let settable = bar
            .as_ref()
            .is_some_and(|bar| bar.is_settable(&AXAttribute::value()).unwrap_or(false));
        let area_frame = frame(area);
        let content = ax_size(area, "AXContentSize");
        let range = area_frame.zip(content).map(|(visible, content)| {
            let content_length = if vertical { content.height } else { content.width };
            let visible_length = if vertical { visible.height } else { visible.width };
            (content_length - visible_length).max(0.0)
        });
        ScrollAxisState {
            bar,
            value,
            settable,
            range,
        }
    }

    fn settle_scroll_axis(
        area: &AXUIElement,
        direction: ScrollDirection,
        before: &ScrollAxisState,
        pid: i32,
        timeout: Duration,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ScrollAxisState, EngineError> {
        let deadline = Instant::now() + timeout;
        let initial = before.value;
        let mut last = read_scroll_axis(area, direction);
        let mut quiet_since = Instant::now();
        loop {
            let changed = scroll_value_changed(initial, last.value);
            let quiet_for = quiet_since.elapsed();
            if (changed && quiet_for >= Duration::from_millis(90))
                || (!changed && quiet_for >= Duration::from_millis(300))
                || Instant::now() >= deadline
            {
                return Ok(last);
            }
            dispatched_pointer_checkpoint(pid, checkpoint)?;
            std::thread::sleep(Duration::from_millis(30));
            let next = read_scroll_axis(area, direction);
            if scroll_value_changed(last.value, next.value) {
                quiet_since = Instant::now();
            }
            last = next;
        }
    }

    fn scroll_value_changed(before: Option<f64>, after: Option<f64>) -> bool {
        match (before, after) {
            (Some(before), Some(after)) => (after - before).abs() > 0.000_001,
            (None, None) => false,
            _ => true,
        }
    }

    fn scroll_effect_direction(
        direction: ScrollDirection,
        before: &ScrollAxisState,
        after: &ScrollAxisState,
    ) -> ScrollEffectDirection {
        let (Some(start), Some(end)) = (before.value, after.value) else {
            return ScrollEffectDirection::Unverified;
        };
        if (end - start).abs() <= 0.000_001 {
            return ScrollEffectDirection::None;
        }
        let toward_end = matches!(direction, ScrollDirection::Down | ScrollDirection::Right);
        if (end > start) == toward_end {
            ScrollEffectDirection::Requested
        } else {
            ScrollEffectDirection::Opposite
        }
    }

    fn ax_element_attribute(element: &AXUIElement, name: &'static str) -> Option<AXUIElement> {
        let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(name));
        element.attribute(&attribute).ok()?.downcast::<AXUIElement>()
    }

    fn ax_number_value(element: &AXUIElement) -> Option<f64> {
        element.value().ok()?.downcast::<CFNumber>()?.to_f64()
    }

    fn same_ax_element(left: &AXUIElement, right: &AXUIElement) -> bool {
        unsafe { CFEqual(left.as_CFTypeRef(), right.as_CFTypeRef()) != 0 }
    }

    fn same_optional_ax_element(
        left: Option<&AXUIElement>,
        right: Option<&AXUIElement>,
    ) -> bool {
        match (left, right) {
            (Some(left), Some(right)) => same_ax_element(left, right),
            (None, None) => true,
            _ => false,
        }
    }

    fn axis_result(before: &ScrollAxisState, after: &ScrollAxisState) -> ScrollAxisResult {
        ScrollAxisResult {
            available: before.bar.is_some(),
            settable: before.settable,
            before_value: before.value,
            after_value: after.value,
            range: before.range,
        }
    }

    fn unverified_scroll_effect() -> ScrollEffectOutcome {
        ScrollEffectOutcome {
            route: ScrollDeliveryRoute::WheelEvent,
            direction: ScrollEffectDirection::Unverified,
            wheel: None,
            fallback_applied: false,
            fallback_error: None,
            axis: ScrollAxisResult {
                available: false,
                settable: false,
                before_value: None,
                after_value: None,
                range: None,
            },
        }
    }

    fn fallback_target_changed(
        before: &ScrollAxisState,
        after: &ScrollAxisState,
        direction: ScrollEffectDirection,
    ) -> ScrollEffectOutcome {
        ScrollEffectOutcome {
            route: ScrollDeliveryRoute::WheelEvent,
            direction,
            wheel: None,
            fallback_applied: false,
            fallback_error: Some("scroll_target_changed".to_string()),
            axis: axis_result(before, after),
        }
    }
