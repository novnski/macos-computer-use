struct PreparedBackgroundRow {
    table: AXUIElement,
    row: AXUIElement,
}

fn prepare_background_row(
    state: &StoredObservation,
    prepared: &PreparedPointerTarget,
    options: &ClickOptions,
) -> Result<Option<PreparedBackgroundRow>, EngineError> {
    if NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion
        >= 15
        || prepared.app.active
        || prepared.plan.global_pointer
        || !matches!(prepared.plan.app_kind, PointerAppKind::Appkit)
        || !matches!(options.delivery, KeyDelivery::Background)
        || !matches!(options.pointer_route, PointerRouteRequest::Auto)
        || !matches!(state.background_modifier, super::BackgroundModifier::Auto)
        || state.click_key.is_some()
        || !matches!(options.button, PointerButton::Left)
        || options.count != 1
        || options.duration_ms != 0
    {
        return Ok(None);
    }
    let point = CGPoint::new(
        prepared.window_frame.x + prepared.point.x - prepared.window_bounds.origin.x,
        prepared.window_frame.y + prepared.point.y - prepared.window_bounds.origin.y,
    );
    let root = AXUIElement::application(prepared.app.pid);
    let _ = root.set_messaging_timeout(0.1);
    let mut hit = std::ptr::null_mut();
    let error = unsafe {
        AXUIElementCopyElementAtPosition(
            root.as_concrete_TypeRef(),
            point.x as f32,
            point.y as f32,
            &raw mut hit,
        )
    };
    if error != 0 || hit.is_null() {
        return Ok(None);
    }
    let mut current = unsafe { AXUIElement::wrap_under_create_rule(hit) };
    let first = current.role().ok().map(|role| role.to_string());
    if !matches!(first.as_deref(), Some("AXStaticText" | "AXCell" | "AXRow")) {
        return Ok(None);
    }
    let mut row = None;
    for _ in 0..20 {
        current
            .set_messaging_timeout(0.1)
            .map_err(|_| EngineError::PointerWindowUnavailable)?;
        let role = current.role().ok().map(|role| role.to_string());
        if role.as_deref() == Some("AXRow") {
            row = Some(current.clone());
        }
        if matches!(role.as_deref(), Some("AXTable" | "AXOutline")) {
            let Some(row) = row else {
                return Ok(None);
            };
            let attribute =
                AXAttribute::<CFType>::new(&CFString::from_static_string("AXSelectedRows"));
            if current.is_settable(&attribute).unwrap_or(false) {
                return Ok(Some(PreparedBackgroundRow {
                    table: current,
                    row,
                }));
            }
            return Ok(None);
        }
        let parent = current
            .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                "AXParent",
            )))
            .ok()
            .and_then(|value| value.downcast::<AXUIElement>());
        let Some(parent) = parent else {
            return Ok(None);
        };
        current = parent;
    }
    Ok(None)
}

fn select_background_row(
    prepared: &PreparedBackgroundRow,
    checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
) -> Result<(), EngineError> {
    checkpoint()
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    let rows = CFArray::from_CFTypes(std::slice::from_ref(&prepared.row));
    prepared
        .table
        .set_attribute(
            &AXAttribute::<CFType>::new(&CFString::from_static_string("AXSelectedRows")),
            rows.as_CFType(),
        )
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
    checkpoint()
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    let actual = prepared
        .table
        .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
            "AXSelectedRows",
        )))
        .ok()
        .and_then(|value| value.downcast::<CFArray>());
    let Some(actual) = actual else {
        return Err(EngineError::AccessibilityActionOutcomeUnknown(
            "row_selection_readback_unavailable".into(),
        ));
    };
    let actual: CFArray<CFType> =
        unsafe { CFArray::wrap_under_get_rule(actual.as_concrete_TypeRef()) };
    if actual.len() != 1
        || !actual
            .iter()
            .any(|value| unsafe { CFEqual(value.as_CFTypeRef(), prepared.row.as_CFTypeRef()) } != 0)
    {
        return Err(EngineError::AccessibilityActionOutcomeUnknown(
            "row_selection_unconfirmed".into(),
        ));
    }
    Ok(())
}
