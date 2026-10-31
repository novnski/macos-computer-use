fn precise_reveal<C: FnOnce() -> Result<(), EngineError>, K: FnMut() -> Result<(), EngineError>>(
    area: &AXUIElement,
    element: &AXUIElement,
    pid: i32,
    legacy: bool,
    before: &PreciseGeometry,
    strategy: ScrollToStrategy,
    dispatch: &mut PreciseDispatch<C, K>,
) -> Result<serde_json::Value, EngineError> {
    let start = frame(element).ok_or_else(|| {
        ax_primitive_error(
            "element_frame_unavailable",
            "The target has no readable frame.",
            false,
        )
    })?;
    if precise_visible(start, before.visible) {
        return Ok(
            serde_json::json!({"strategy":"none","alreadyVisible":true,"revealed":true,"attempts":[],"before":before.json(),"after":before.json(),"elementFrame":precise_frame_json(start)}),
        );
    }
    let order = match strategy {
        ScrollToStrategy::Auto => vec![
            ScrollToStrategy::ScrollToVisible,
            ScrollToStrategy::MakeRectVisible,
            ScrollToStrategy::ScrollBar,
        ],
        ScrollToStrategy::PageAction => {
            return Err(ax_primitive_error(
                "invalid_scroll_strategy",
                "Reveal supports auto, scroll_to_visible, make_rect_visible or scroll_bar.",
                false,
            ));
        }
        other => vec![other],
    };
    let mut attempts = Vec::new();
    let mut current = before.clone();
    for route in order {
        dispatch.check()?;
        let rect = frame(element).ok_or_else(|| {
            ax_primitive_error(
                "element_frame_unavailable",
                "The target stopped exposing its frame.",
                dispatch.dispatched,
            )
        })?;
        let mut code = 0;
        match route {
            ScrollToStrategy::ScrollToVisible => {
                if !element
                    .action_names()
                    .map_err(|e| EngineError::AccessibilityRead(e.to_string()))?
                    .iter()
                    .any(|name| name.to_string() == "AXScrollToVisible")
                {
                    attempts.push(serde_json::json!({"strategy":route,"available":false}));
                    continue;
                }
                element
                    .set_messaging_timeout(0.5)
                    .map_err(|e| EngineError::ActionPreparation(e.to_string()))?;
                dispatch.before()?;
                if let Err(error) = element.perform_action(&CFString::new("AXScrollToVisible")) {
                    code = precise_ax_code(&error);
                }
            }
            ScrollToStrategy::MakeRectVisible => {
                let attr = AXAttribute::<CFType>::new(&CFString::from_static_string(
                    "AXMakeScreenRectVisible",
                ));
                let supported = area
                    .attribute_names()
                    .map_err(|e| EngineError::AccessibilityRead(e.to_string()))?
                    .iter()
                    .any(|name| name.to_string() == "AXMakeScreenRectVisible");
                if !supported || !area.is_settable(&attr).unwrap_or(false) {
                    attempts.push(serde_json::json!({"strategy":route,"available":false}));
                    continue;
                }
                let value = CGRect::new(
                    &CGPoint::new(rect.x, rect.y),
                    &CGSize::new(rect.width, rect.height),
                );
                let raw = unsafe {
                    AXValueCreate(
                        accessibility_sys::kAXValueTypeCGRect,
                        (&raw const value).cast::<c_void>(),
                    )
                };
                if raw.is_null() {
                    return Err(ax_primitive_error(
                        "range_failed",
                        "Could not construct the reveal rectangle.",
                        dispatch.dispatched,
                    ));
                }
                let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
                area.set_messaging_timeout(0.5)
                    .map_err(|e| EngineError::ActionPreparation(e.to_string()))?;
                dispatch.before()?;
                if let Err(error) = area.set_attribute(&attr, value) {
                    code = precise_ax_code(&error);
                }
            }
            ScrollToStrategy::ScrollBar => {
                let delta = |low: f64, length: f64, visible_low: f64, visible_length: f64| {
                    if low < visible_low || length > visible_length {
                        low - visible_low
                    } else if low + length > visible_low + visible_length {
                        low + length - visible_low - visible_length
                    } else {
                        0.0
                    }
                };
                let dx = delta(rect.x, rect.width, current.visible.x, current.visible.width);
                let dy = delta(
                    rect.y,
                    rect.height,
                    current.visible.y,
                    current.visible.height,
                );
                let mut plan = Vec::new();
                let mut usable = true;
                for (axis, distance) in [(&current.vertical, dy), (&current.horizontal, dx)] {
                    if distance.abs() > 0.5 {
                        if let (Some(range), Some(value)) =
                            (axis.range().filter(|r| *r > 0.0), axis.value)
                        {
                            if axis.bar.is_some() && axis.settable {
                                plan.push((axis, value + distance / range));
                            } else {
                                usable = false;
                            }
                        } else {
                            usable = false;
                        }
                    }
                }
                if !usable || plan.is_empty() {
                    attempts.push(serde_json::json!({"strategy":route,"available":false}));
                    continue;
                }
                for (axis, value) in plan {
                    dispatch.set(axis, value)?;
                }
            }
            _ => unreachable!("validated reveal strategy"),
        }
        if code == kAXErrorCannotComplete {
            return Err(ax_primitive_error(
                "accessibility_error",
                "Reveal timed out; do not replay it or try another strategy.",
                true,
            ));
        }
        let after = precise_settle(area, pid, legacy, &current, Some(element), dispatch)?;
        let frame = frame(element);
        let revealed = frame.is_some_and(|rect| precise_visible(rect, after.visible));
        attempts.push(serde_json::json!({"strategy":route,"available":true,"axError":code,"moved":after.changed(&current),"revealed":revealed}));
        current = after;
        if revealed {
            return Ok(
                serde_json::json!({"strategy":route,"alreadyVisible":false,"revealed":true,"attempts":attempts,"before":before.json(),"after":current.json(),"elementFrame":frame.map(precise_frame_json)}),
            );
        }
    }
    let mut error = ax_primitive_error(
        if current.changed(before) {
            "reveal_incomplete"
        } else {
            "reveal_unavailable"
        },
        "The target remains outside the scroll area. Observe before deciding what to do; no wheel fallback was sent.",
        dispatch.dispatched,
    );
    if let EngineError::Structured { details, .. } = &mut error {
        details["attempts"] = serde_json::json!(attempts);
        details["before"] = before.json();
        details["after"] = current.json();
    }
    Err(error)
}
