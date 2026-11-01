fn pointer_policy_guard(
    prepared: &PreparedPointerTarget,
    foreground: bool,
    path: &[CGPoint],
) -> Result<(), EngineError> {
    if prepared.plan.global_pointer && !foreground {
        return Err(EngineError::PointerRequiresForeground);
    }
    if prepared.plan.gtk {
        gtk_guard_path(prepared.app.pid, prepared.window_id, path)?;
    }
    Ok(())
}

fn gtk_guard_path(pid: i32, window_id: u32, path: &[CGPoint]) -> Result<(), EngineError> {
    let list = create_window_list(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID,
    )
    .ok_or(EngineError::WindowNotFound)?;
    let descriptions = create_description_from_array(list).ok_or(EngineError::WindowNotFound)?;
    if descriptions.len() > 4096 {
        return Err(EngineError::PointerWindowUnavailable);
    }
    let owner = unsafe { CFString::wrap_under_get_rule(kCGWindowOwnerPID) };
    let number = unsafe { CFString::wrap_under_get_rule(kCGWindowNumber) };
    let layer = unsafe { CFString::wrap_under_get_rule(kCGWindowLayer) };
    let bounds = unsafe { CFString::wrap_under_get_rule(kCGWindowBounds) };
    let mut found = false;
    for row in descriptions.iter() {
        if dictionary_number(&row, &owner) != Some(i64::from(pid))
            || dictionary_number(&row, &layer) != Some(0)
        {
            continue;
        }
        if dictionary_number(&row, &number) == Some(i64::from(window_id)) {
            found = true;
            break;
        }
        let rect = row
            .find(&bounds)
            .and_then(|value| value.downcast::<CFDictionary>())
            .and_then(|value| CGRect::from_dict_representation(&value))
            .ok_or(EngineError::PointerWindowUnavailable)?;
        let covered = path.iter().any(|point| rect.contains(point))
            || path
                .windows(2)
                .any(|pair| pointer_segment_intersects(pair[0], pair[1], rect));
        if covered {
            return Err(EngineError::Remote{code:"window_covered".into(),message:"Another window of this GTK app covers the intended observed window along this path. Raise the intended window, observe again, and then decide the next input.".into(),outcome:mcu_protocol::Outcome::Refused});
        }
    }
    if !found {
        return Err(EngineError::PointerWindowUnavailable);
    }
    Ok(())
}

fn pointer_segment_intersects(a: CGPoint, b: CGPoint, rect: CGRect) -> bool {
    let mut first = 0.0_f64;
    let mut last = 1.0_f64;
    for (origin, delta, min, max) in [
        (
            a.x,
            b.x - a.x,
            rect.origin.x,
            rect.origin.x + rect.size.width,
        ),
        (
            a.y,
            b.y - a.y,
            rect.origin.y,
            rect.origin.y + rect.size.height,
        ),
    ] {
        if delta.abs() < f64::EPSILON {
            if origin < min || origin > max {
                return false;
            }
        } else {
            let left = (min - origin) / delta;
            let right = (max - origin) / delta;
            first = first.max(left.min(right));
            last = last.min(left.max(right));
            if first > last {
                return false;
            }
        }
    }
    first <= 1.0 && last >= 0.0
}

pub(super) fn focus_click(
    state: &StoredObservation,
    element_id: &str,
    consume: impl FnOnce() -> Result<(), EngineError>,
    checkpoint: impl Fn() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    let started = Instant::now();
    let target = validated_target(state, element_id)?;
    if !matches!(
        target.observed.role.as_deref(),
        Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "AXCell")
    ) {
        return Err(EngineError::ActionUnsupported("AXFocused".into()));
    }
    let attribute = AXAttribute::<CFType>::new(&CFString::from_static_string("AXFocused"));
    if !target
        .element
        .is_settable(&attribute)
        .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?
    {
        return Err(EngineError::ActionUnsupported("AXFocused".into()));
    }
    consume()?;
    checkpoint()
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    target
        .element
        .set_attribute(&attribute, CFBoolean::true_value().as_CFType())
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
    type_focus_matches(&target.element, target.app.pid)
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    Ok(action_result(
        target.app,
        element_id,
        "AXFocusForClick",
        started,
    ))
}

pub(super) fn verify_pointer_override(requested: PointerRouteRequest) -> Result<(), EngineError> {
    if matches!(
        requested,
        PointerRouteRequest::Skylight | PointerRouteRequest::SkylightPrimer
    ) && skylight_pointer().is_none()
    {
        Err(EngineError::SkyLightUnavailable)
    } else {
        Ok(())
    }
}
