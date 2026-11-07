fn latch_compatibility_wait_event(
    condition: &CompatibilityWaitCondition,
    state: &mut CompatibilityWaitState,
    event: &compatibility_wait::NativeWaitEvent,
    app: Option<&RunningApplication>,
) {
    use CompatibilityWaitCondition as C;
    match condition {
        C::Element {
            state: condition, ..
        } if condition == "valueChanged" && event.notification == "AXValueChanged" => {
            if let Some(row) = &event.element
                && !row.secure
            {
                state.latched |= state.values.get(&row.id).is_some_and(|before| {
                    *before
                        != row
                            .value_fingerprint
                            .or_else(|| row.value.as_ref().map(wait_hash))
                });
            }
        }
        C::Window {
            event: condition,
            window_type,
            title,
            exact,
        } => {
            if condition == "closed"
                && event.notification == "AXUIElementDestroyed"
                && event
                    .element_id
                    .as_ref()
                    .is_some_and(|id| state.ids.contains(id))
            {
                state.latched = true;
            }
            if condition == "created"
                && matches!(
                    event.notification.as_str(),
                    "AXWindowCreated" | "AXSheetCreated" | "AXCreated"
                )
                && let Some(row) = &event.element
            {
                let kind = window_type.as_deref().unwrap_or("any");
                let role = row.role.as_deref();
                let dialog = matches!(row.subrole.as_deref(), Some("AXDialog" | "AXSystemDialog"));
                let type_matches = match kind {
                    "sheet" => role == Some("AXSheet"),
                    "dialog" => role == Some("AXWindow") && dialog,
                    "window" => role == Some("AXWindow") && !dialog,
                    _ => matches!(role, Some("AXWindow" | "AXSheet")),
                };
                if type_matches
                    && !state.ids.contains(&row.id)
                    && title.as_ref().is_none_or(|expected| {
                        row.title.as_ref().is_some_and(|actual| {
                            if *exact {
                                actual == expected
                            } else {
                                actual.contains(expected)
                            }
                        })
                    })
                {
                    state.latched = true;
                }
            }
        }
        C::FocusChanged { selector } if event.notification == "AXFocusedUIElementChanged" => {
            if let Some(row) = &event.element
                && state.focus.as_ref() != Some(&row.id)
                && selector
                    .as_ref()
                    .is_none_or(|selector| compatibility_match(selector, row))
            {
                state.latched = true;
            }
        }
        C::App {
            event: condition,
            bundle_id,
            ..
        } => {
            if let Some(event_app) = &event.app {
                let target_matches = if let Some(bundle) = bundle_id {
                    event_app.bundle_id.as_ref() == Some(bundle)
                } else {
                    app.is_some_and(|app| {
                        app.pid == event_app.pid && app.bundle_id == event_app.bundle_id
                    })
                };
                if target_matches
                    && condition == "launched"
                    && event.notification == "NSWorkspaceDidLaunchApplicationNotification"
                    && state
                        .baseline_pids
                        .as_ref()
                        .is_some_and(|baseline| !baseline.contains(&event_app.pid))
                {
                    state.launched_pid.get_or_insert(event_app.pid);
                    state.latched = true;
                }
                if target_matches
                    && condition == "terminated"
                    && event.notification == "NSWorkspaceDidTerminateApplicationNotification"
                {
                    state.latched = true;
                }
            }
        }
        _ => {}
    }
}
