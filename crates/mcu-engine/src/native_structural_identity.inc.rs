fn structural_descendants<'a>(
    rows: &'a [ObservedElement],
    parent: &str,
) -> HashMap<&'a str, &'a ObservedElement> {
    let mut selected = HashSet::from([parent.to_string()]);
    loop {
        let before = selected.len();
        for row in rows {
            if row
                .parent_id
                .as_ref()
                .is_some_and(|parent| selected.contains(parent))
            {
                selected.insert(row.id.clone());
            }
        }
        if selected.len() == before {
            break;
        }
    }
    rows.iter()
        .filter(|row| row.id != parent && selected.contains(&row.id))
        .map(|row| (row.id.as_str(), row))
        .collect()
}

fn same_structural_scroll(
    state: &StoredObservation,
    current: &[ObservedElement],
    id: &str,
) -> bool {
    let before = structural_descendants(&state.elements, id);
    let after = structural_descendants(current, id);
    !before.is_empty()
        && before.len() == after.len()
        && before.iter().all(|(id, before)| {
            after.get(id).is_some_and(|after| {
                before.parent_id == after.parent_id
                    && before.role == after.role
                    && before.subrole == after.subrole
                    && before.identifier == after.identifier
                    && before.title == after.title
                    && before.text == after.text
                    && before.description == after.description
                    && before.secure == after.secure
                    && before.value_fingerprint == after.value_fingerprint
                    && before.child_count == after.child_count
                    && (before.frame.is_none() && after.frame.is_none()
                        || same_frame(before.frame, after.frame))
            })
        })
}

fn protected_observed_ancestor(rows: &[ObservedElement], id: &str) -> bool {
    let mut current = Some(id);
    let mut seen = HashSet::new();
    while let Some(id) = current {
        if !seen.insert(id) {
            break;
        }
        let Some(row) = rows.iter().find(|row| row.id == id) else {
            break;
        };
        if row.role.as_deref() == Some("AXWindow")
            && matches!(
                row.subrole.as_deref(),
                Some("AXSystemDialog" | "AXSecureTextField")
            )
        {
            return true;
        }
        current = row.parent_id.as_deref();
    }
    false
}

fn focused_target_id_inner(state: &StoredObservation) -> Result<String, EngineError> {
    let app = resolve_target(&AppTarget::Pid { pid: state.app.pid })?;
    if app.name != state.app.name || app.bundle_id != state.app.bundle_id {
        return Err(EngineError::ElementChanged);
    }
    let root = AXUIElement::application(app.pid);
    root.set_messaging_timeout(0.2)
        .map_err(|_| EngineError::NoFocusedElement)?;
    let focused = root
        .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
            "AXFocusedUIElement",
        )))
        .ok()
        .and_then(|value| value.downcast::<AXUIElement>())
        .ok_or(EngineError::NoFocusedElement)?;
    let mut pid = 0;
    let code = unsafe {
        accessibility_sys::AXUIElementGetPid(focused.as_concrete_TypeRef(), &raw mut pid)
    };
    if code != 0 || pid != app.pid {
        return Err(EngineError::ElementChanged);
    }
    focused.set_messaging_timeout(0.2).map_err(|_| {
        EngineError::AccessibilityRead("focused role timeout could not be set".into())
    })?;
    let role = focused.role().map_err(|_| {
        EngineError::AccessibilityRead("focused role could not be read".into())
    })?.to_string();
    let id = stable_element_id(app.pid, &focused);
    if matches!(role.as_str(), "AXWindow" | "AXApplication") {
        // Never send input to the root. An observed focused control might have lost focus,
        // including when AX also marked the window focused, so keep that outcome stale.
        let had_control = state.elements.iter().any(|row| {
            row.focused == Some(true)
                && !matches!(row.role.as_deref(), Some("AXWindow" | "AXApplication"))
        });
        return Err(if had_control {
            EngineError::ElementChanged
        } else {
            EngineError::NoFocusedElement
        });
    }
    if !state
        .elements
        .iter()
        .any(|row| row.id == id && row.focused == Some(true))
    {
        return Err(EngineError::ElementChanged);
    }
    Ok(id)
}

pub(super) fn focused_target_id(
    state: &StoredObservation,
    control: &RequestControl,
) -> Result<String, EngineError> {
    let state = state.clone();
    system_passive_read(control, Duration::from_millis(500), move |_| {
        focused_target_id_inner(&state)
    })
}
