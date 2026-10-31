pub(super) fn precise_scroll(
    state: &StoredObservation,
    options: &ScrollToOptions,
    consume: impl FnOnce() -> Result<(), EngineError>,
    checkpoint: impl FnMut() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    if options.pages == 0 || options.pages > 50 {
        return Err(ax_primitive_error(
            "invalid_input",
            "pages must be 1–50.",
            false,
        ));
    }
    if [options.vertical, options.horizontal]
        .into_iter()
        .flatten()
        .any(|v| !v.is_finite() || !(0.0..=1.0).contains(&v))
    {
        return Err(ax_primitive_error(
            "invalid_scroll_position",
            "Scroll positions must be finite fractions from 0 to 1.",
            false,
        ));
    }
    if matches!(options.mode, ScrollToMode::Position)
        && options.vertical.is_none()
        && options.horizontal.is_none()
    {
        return Err(ax_primitive_error(
            "invalid_scroll_position",
            "Supply vertical and/or horizontal fractions.",
            false,
        ));
    }
    if matches!(options.mode, ScrollToMode::Page) && options.direction.is_none() {
        return Err(ax_primitive_error(
            "invalid_direction",
            "Page scrolling needs up, down, left or right.",
            false,
        ));
    }
    let started = Instant::now();
    let target = validated_target(state, &options.element_id)?;
    let mut dispatch = PreciseDispatch {
        consume: Some(consume),
        checkpoint,
        dispatched: false,
    };
    dispatch.check()?;
    let legacy = precise_legacy_scrollers(&mut || dispatch.check())?;
    let from = if matches!(options.mode, ScrollToMode::Reveal) {
        target.element.parent().map_err(|_| {
            ax_primitive_error(
                "not_in_scroll_area",
                "The target is not inside a scroll area.",
                false,
            )
        })?
    } else {
        target.element.clone()
    };
    let area = enclosing_scroll_area(&from).ok_or_else(|| {
        ax_primitive_error(
            if matches!(options.mode, ScrollToMode::Reveal) {
                "not_in_scroll_area"
            } else {
                "not_scrollable"
            },
            "The target has no enclosing accessible scroll area.",
            false,
        )
    })?;
    let before = precise_geometry(&area, target.app.pid, legacy).ok_or_else(|| {
        ax_primitive_error(
            "scroll_geometry_unavailable",
            "The scroll area does not expose bounded readable geometry.",
            false,
        )
    })?;
    let mut report = match options.mode {
        ScrollToMode::Position => precise_position(
            &area,
            target.app.pid,
            legacy,
            &before,
            options,
            &mut dispatch,
        )?,
        ScrollToMode::Page => precise_page(
            &area,
            target.app.pid,
            legacy,
            &before,
            options,
            &mut dispatch,
        )?,
        ScrollToMode::Reveal => precise_reveal(
            &area,
            &target.element,
            target.app.pid,
            legacy,
            &before,
            options.strategy,
            &mut dispatch,
        )?,
    };
    report["mode"] = serde_json::json!(options.mode);
    dispatch.check()?;
    let mut result = action_result(target.app, &options.element_id, "AXScrollTo", started);
    result.dispatched = dispatch.dispatched;
    result.ax_scroll = Some(report);
    Ok(result)
}
fn precise_position<
    C: FnOnce() -> Result<(), EngineError>,
    K: FnMut() -> Result<(), EngineError>,
>(
    area: &AXUIElement,
    pid: i32,
    legacy: bool,
    before: &PreciseGeometry,
    options: &ScrollToOptions,
    dispatch: &mut PreciseDispatch<C, K>,
) -> Result<serde_json::Value, EngineError> {
    let requested = [
        ("vertical", &before.vertical, options.vertical),
        ("horizontal", &before.horizontal, options.horizontal),
    ];
    for (name, axis, value) in &requested {
        if value.is_some() {
            if axis.bar.is_none() {
                return Err(ax_primitive_error(
                    "scroll_bar_unavailable",
                    format!("The area exposes no {name} scroll bar; nothing moved."),
                    false,
                ));
            }
            if !axis.settable {
                return Err(ax_primitive_error(
                    "scroll_value_not_settable",
                    format!("The {name} scroll bar is not settable; nothing moved."),
                    false,
                ));
            }
            if axis.range().is_some_and(|range| range <= 0.0) {
                return Err(ax_primitive_error(
                    "not_scrollable",
                    format!("The content fits on the {name} axis."),
                    false,
                ));
            }
        }
    }
    let frames = precise_content_frames(area);
    let mut codes = serde_json::json!({});
    for (name, axis, value) in requested {
        if let Some(value) = value {
            codes[name] = serde_json::json!(dispatch.set(axis, value)?);
        }
    }
    let mut after = precise_settle(area, pid, legacy, before, None, dispatch)?;
    if before.vertical.content.is_none() || before.horizontal.content.is_none() {
        precise_measure(area, pid, before, &frames, &after);
        after = precise_geometry(area, pid, legacy).ok_or_else(|| {
            ax_primitive_error(
                "scroll_geometry_unavailable",
                "The moved area's geometry became unreadable.",
                true,
            )
        })?;
    }
    let mut achieved = serde_json::json!({});
    let mut matched = true;
    for (name, axis, value) in [
        ("vertical", &after.vertical, options.vertical),
        ("horizontal", &after.horizontal, options.horizontal),
    ] {
        if let Some(requested) = value {
            achieved[name] = serde_json::json!(axis.value);
            matched &= axis
                .value
                .is_some_and(|value| (value - requested).abs() <= 0.002);
        }
    }
    Ok(
        serde_json::json!({"strategy":"scroll_bar","requested":{"vertical":options.vertical,"horizontal":options.horizontal},"achieved":achieved,"withinTolerance":matched,"tolerance":0.002,"axErrors":codes,"before":before.json(),"after":after.json()}),
    )
}
fn precise_page<C: FnOnce() -> Result<(), EngineError>, K: FnMut() -> Result<(), EngineError>>(
    area: &AXUIElement,
    pid: i32,
    legacy: bool,
    before: &PreciseGeometry,
    options: &ScrollToOptions,
    dispatch: &mut PreciseDispatch<C, K>,
) -> Result<serde_json::Value, EngineError> {
    let direction = options.direction.ok_or_else(|| {
        ax_primitive_error(
            "invalid_direction",
            "Page scrolling needs a direction.",
            false,
        )
    })?;
    let (vertical, toward_end, action) = match direction {
        ScrollDirection::Up => (true, false, "AXScrollUpByPage"),
        ScrollDirection::Down => (true, true, "AXScrollDownByPage"),
        ScrollDirection::Left => (false, false, "AXScrollLeftByPage"),
        ScrollDirection::Right => (false, true, "AXScrollRightByPage"),
    };
    let axis = if vertical {
        &before.vertical
    } else {
        &before.horizontal
    };
    let bar_usable =
        axis.bar.is_some() && axis.settable && axis.range().is_some() && axis.value.is_some();
    let page_action = area
        .action_names()
        .map_err(|e| EngineError::AccessibilityRead(e.to_string()))?
        .iter()
        .any(|name| name.to_string() == action);
    let strategy = match options.strategy {
        ScrollToStrategy::Auto if bar_usable => ScrollToStrategy::ScrollBar,
        ScrollToStrategy::Auto if page_action => ScrollToStrategy::PageAction,
        other => other,
    };
    let mut codes = Vec::new();
    let mut after = before.clone();
    let chosen = match strategy {
        ScrollToStrategy::ScrollBar => {
            let range = axis.range().filter(|range| *range > 0.0).ok_or_else(|| {
                ax_primitive_error(
                    "scroll_bar_unavailable",
                    "Paging by scroll bar requires a readable document range.",
                    false,
                )
            })?;
            let value = axis.value.ok_or_else(|| {
                ax_primitive_error(
                    "scroll_bar_unavailable",
                    "The scroll bar value is unavailable.",
                    false,
                )
            })?;
            let page = (axis.visible - 10.0).max(axis.visible / 2.0);
            codes.push(dispatch.set(
                axis,
                value
                    + if toward_end { 1.0 } else { -1.0 } * f64::from(options.pages) * page / range,
            )?);
            after = precise_settle(area, pid, legacy, before, None, dispatch)?;
            "scroll_bar"
        }
        ScrollToStrategy::PageAction => {
            if !page_action {
                return Err(ax_primitive_error(
                    "page_action_unavailable",
                    format!("The area does not list {action}."),
                    false,
                ));
            }
            for page in 0..options.pages {
                dispatch.before()?;
                area.set_messaging_timeout(0.5)
                    .map_err(|e| ax_primitive_error("accessibility_error", e.to_string(), true))?;
                let error = area.perform_action(&CFString::new(action)).err();
                let code = error.as_ref().map_or(0, precise_ax_code);
                codes.push(code);
                if code == kAXErrorCannotComplete {
                    return Err(ax_primitive_error(
                        "accessibility_error",
                        format!("{action} timed out; do not replay it."),
                        true,
                    ));
                }
                let previous = after;
                after = precise_settle(area, pid, legacy, &previous, None, dispatch)?;
                let (a, b) = if vertical {
                    (previous.vertical.value, after.vertical.value)
                } else {
                    (previous.horizontal.value, after.horizontal.value)
                };
                if let (Some(a), Some(b)) = (a, b) {
                    if (b - a).abs() > 0.00001 && (b > a) != toward_end {
                        return Err(ax_primitive_error(
                            "page_direction_inverted",
                            format!(
                                "{action} moved the wrong direction on page {}; observe again and prefer scroll_bar.",
                                page + 1
                            ),
                            true,
                        ));
                    }
                }
            }
            "page_action"
        }
        ScrollToStrategy::Auto => {
            return Err(ax_primitive_error(
                "scroll_bar_unavailable",
                "The area exposes neither a usable scroll bar with document size nor a page action.",
                false,
            ));
        }
        _ => {
            return Err(ax_primitive_error(
                "invalid_scroll_strategy",
                "Paging supports auto, scroll_bar or page_action.",
                false,
            ));
        }
    };
    let last = if vertical {
        &after.vertical
    } else {
        &after.horizontal
    };
    let delta = last.value.zip(axis.value).map(|(a, b)| a - b);
    let points = last.offset().zip(axis.offset()).map(|(a, b)| a - b);
    let moved = delta.is_some_and(|delta| delta.abs() > 0.00001);
    Ok(
        serde_json::json!({"strategy":chosen,"direction":direction,"pages":options.pages,"moved":moved,"directionMatched":delta.map(|delta|!moved||(delta>0.0)==toward_end),"deltaValue":delta,"deltaPoints":points,"axErrors":codes,"before":before.json(),"after":after.json()}),
    )
}
