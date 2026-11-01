// The caller validates the exact session-owned source before this passive geometry probe.
// The result never grants authority; the action still validates the exact native target.
pub(super) fn batch_target_needs_refresh(
    state: &StoredObservation,
    element_id: &str,
) -> Result<bool, EngineError> {
    let expected = state.elements.iter().find(|row| row.id == element_id)
        .ok_or(EngineError::ElementNotObserved)?;
    let element = wait_retained_element(state.app.pid, element_id)
        .ok_or(EngineError::ElementChanged)?;
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(250));
    budget.per_read = Duration::from_millis(100);
    let live = frame_budgeted(&element, &mut budget);
    if !budget.structurally_complete() || live.is_none() {
        return Err(EngineError::ElementChanged);
    }
    Ok(!same_frame(live, expected.frame))
}

// Only private resized-target replacements need this extra live owner/window check.
fn batch_validate_resized_window(
    state: &StoredObservation,
    element: &AXUIElement,
    current: &ObservedElement,
) -> Result<(), EngineError> {
    let window = if current.role.as_deref() == Some("AXWindow") {
        element.clone()
    } else {
        element.window().or_else(|_| element.top_level_ui_element())
            .map_err(|_| EngineError::PointerWindowUnavailable)?
    };
    let observed = pointer_observed_window(state, &window)?;
    pointer_validate_window(state, &window, observed, false)?;
    Ok(())
}
