fn validate_compatibility_wait(options: &CompatibilityWaitOptions) -> Result<(), EngineError> {
    use CompatibilityWaitCondition as C;
    let refuse = |message: String| EngineError::Structured {
        code: "invalid_condition".into(),
        message: format!("invalid_condition: {message}; nothing was sent"),
        details: serde_json::json!({"outcome":"refused","replay":false}),
    };
    if options.conditions.is_empty() || options.conditions.len() > 16 {
        return Err(refuse("conditions must list 1-16 conditions".into()));
    }
    if options.timeout_ms > 120_000 {
        return Err(refuse("timeoutMs must be between 0 and 120000".into()));
    }
    if !(10..=5000).contains(&options.recheck_ms) {
        return Err(refuse("recheckMs must be between 10 and 5000".into()));
    }
    if !(1..=2000).contains(&options.limit) || !(1..=30).contains(&options.depth) {
        return Err(refuse("limit must be 1-2000 and depth 1-30".into()));
    }
    let has_app = options.target.is_some();
    let mut visual_windows = HashSet::new();
    for (index, condition) in options.conditions.iter().enumerate() {
        let label = format!("conditions[{index}]");
        let needs_app = |kind: &str| {
            refuse(format!(
                "{label} (kind {kind}) watches the wait's app: pass app (a name or bundle ID)"
            ))
        };
        let selector = match condition {
            C::Element {
                state, from_value, ..
            } => {
                if !matches!(
                    state.as_str(),
                    "appears" | "disappears" | "enabled" | "focused" | "valueChanged"
                ) {
                    return Err(refuse(format!(
                        "{label}.state must be appears, disappears, enabled, focused or valueChanged"
                    )));
                }
                if from_value.is_some() && state != "valueChanged" {
                    return Err(refuse(format!(
                        "{label}.fromValue is a string for valueChanged only"
                    )));
                }
                if from_value
                    .as_ref()
                    .is_some_and(|value| value.len() > 100_000)
                {
                    return Err(refuse(format!("{label}.fromValue exceeds 100000 bytes")));
                }
                condition_selector(condition)
            }
            _ => condition_selector(condition),
        };
        if let Some(selector) = selector {
            if [
                &selector.role,
                &selector.subrole,
                &selector.title,
                &selector.identifier,
                &selector.description,
            ]
            .iter()
            .any(|value| value.as_ref().is_some_and(|value| value.len() > 4000))
                || selector
                    .value
                    .as_ref()
                    .is_some_and(|value| value.len() > 100_000)
            {
                return Err(refuse(format!("{label}.match exceeds its bounds")));
            }
            if matches!(condition, C::Element { .. })
                && [
                    &selector.role,
                    &selector.subrole,
                    &selector.title,
                    &selector.identifier,
                    &selector.value,
                    &selector.description,
                ]
                .iter()
                .all(|value| value.is_none())
            {
                return Err(refuse(format!(
                    "{label}.match needs at least one of role, subrole, title, identifier, value, description"
                )));
            }
        }
        match condition {
            C::Element { .. } if !has_app => return Err(needs_app("element")),
            C::FocusChanged { .. } if !has_app => return Err(needs_app("focusChanged")),
            C::VisualSettle { .. } if !has_app => return Err(needs_app("visualSettle")),
            C::Window {
                event,
                window_type,
                title,
                ..
            } => {
                if !has_app {
                    return Err(needs_app("window"));
                }
                if !matches!(event.as_str(), "created" | "closed") {
                    return Err(refuse(format!("{label}.event must be created or closed")));
                }
                if window_type.as_ref().is_some_and(|value| {
                    !matches!(value.as_str(), "any" | "window" | "sheet" | "dialog")
                }) {
                    return Err(refuse(format!(
                        "{label}.type must be any, window, sheet or dialog"
                    )));
                }
                if title
                    .as_ref()
                    .is_some_and(|value| value.is_empty() || value.len() > 4000)
                {
                    return Err(refuse(format!("{label}.title must be a non-empty string")));
                }
            }
            C::App {
                event,
                bundle_id,
                threshold_ms,
            } => {
                if !matches!(event.as_str(), "launched" | "terminated" | "notResponding") {
                    return Err(refuse(format!(
                        "{label}.event must be launched, terminated or notResponding"
                    )));
                }
                if bundle_id
                    .as_ref()
                    .is_some_and(|value| value.is_empty() || value.len() > 1024)
                {
                    return Err(refuse(format!("{label}.bundleId must be a non-empty string")));
                }
                if event == "launched" && bundle_id.is_none() {
                    return Err(refuse(format!(
                        "{label}.bundleId is required with event launched: the bundle ID of the app to wait for, e.g. \"com.apple.Safari\" (the wait's own app is already running)"
                    )));
                }
                if event == "terminated" && bundle_id.is_none() && !has_app {
                    return Err(refuse(format!(
                        "{label}.bundleId is required with event terminated unless the wait has an app"
                    )));
                }
                if event == "notResponding" {
                    if bundle_id.is_some() {
                        return Err(refuse(format!(
                            "{label}.bundleId is not used with event notResponding, which watches the wait's app; omit it"
                        )));
                    }
                    if !has_app {
                        return Err(needs_app("app notResponding"));
                    }
                }
                if threshold_ms.is_some_and(|value| !(250..=10_000).contains(&value)) {
                    return Err(refuse(format!(
                        "{label}.thresholdMs must be between 250 and 10000"
                    )));
                }
            }
            C::VisualSettle {
                quiet_ms,
                window_id,
            } => {
                if quiet_ms.is_some_and(|value| !(100..=10_000).contains(&value)) {
                    return Err(refuse(format!("{label}.quietMs must be between 100 and 10000")));
                }
                if *window_id == Some(0) {
                    return Err(refuse(format!("{label}.windowId must be a positive integer")));
                }
                visual_windows.insert(window_id.unwrap_or(0));
            }
            C::File {
                path,
                state,
                stable_ms,
            } => {
                if !path.starts_with('/') || path.contains('\0') || path.len() > 1024 {
                    return Err(refuse(format!(
                        "{label}.path must be an absolute path under 1024 bytes"
                    )));
                }
                if !matches!(state.as_str(), "exists" | "stable") {
                    return Err(refuse(format!("{label}.state must be exists or stable")));
                }
                if stable_ms.is_some_and(|value| !(100..=60_000).contains(&value)) {
                    return Err(refuse(format!(
                        "{label}.stableMs must be between 100 and 60000"
                    )));
                }
            }
            _ => {}
        }
    }
    if visual_windows.len() > 1 {
        return Err(refuse(
            "All visualSettle conditions in one wait must watch the same window".into(),
        ));
    }
    Ok(())
}

fn condition_selector(condition: &CompatibilityWaitCondition) -> Option<&WaitMatch> {
    match condition {
        CompatibilityWaitCondition::Element { selector, .. } => Some(selector),
        CompatibilityWaitCondition::FocusChanged { selector } => selector.as_ref(),
        _ => None,
    }
}
