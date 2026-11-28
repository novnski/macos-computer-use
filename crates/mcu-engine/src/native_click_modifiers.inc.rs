fn prepare_click_modifiers(
    state: &StoredObservation,
    delivery: KeyDelivery,
) -> Result<(Vec<CGEvent>, Vec<CGEvent>, CGEventFlags), EngineError> {
    let Some(key) = state.click_key.as_deref().filter(|key| !key.is_empty()) else {
        return Ok((Vec::new(), Vec::new(), CGEventFlags::empty()));
    };
    if key.len() > 128 {
        return Err(EngineError::UnsupportedKey(
            "held key exceeds 128 bytes".into(),
        ));
    }
    let focused_id = if matches!(delivery, KeyDelivery::ForegroundLease) {
        // Chromium can mark containers focused before the actual control in the tree.
        // Bind a foreground held key to the app's exact observed live focused element.
        focused_target_id_inner(state)?
    } else {
        state
            .elements
            .iter()
            .find(|row| row.focused == Some(true))
            .ok_or(EngineError::NoFocusedElement)?
            .id
            .clone()
    };
    let target = validated_target(state, &focused_id)?;
    if target.observed.secure {
        return Err(EngineError::SecureField);
    }
    type_focus_matches(&target.element, state.app.pid)?;
    let source = CGEventSource::new(CGEventSourceStateID::Private)
        .map_err(|()| EngineError::EventCreation)?;
    let mut flags = CGEventFlags::empty();
    let mut keys = Vec::new();
    let mut down = Vec::new();
    let mut seen = HashSet::new();
    for part in key.to_lowercase().split('+') {
        let (code, modifier) = if let Some((code, flag)) = modifier_key(part) {
            (code, Some(flag))
        } else {
            (
                key_code(part)
                    .ok_or_else(|| EngineError::UnsupportedKey(part.chars().take(64).collect()))?,
                None,
            )
        };
        if !seen.insert(code) {
            return Err(EngineError::UnsupportedKey("duplicate held key".into()));
        }
        if let Some(modifier) = modifier {
            flags.insert(modifier);
        }
        let event = CGEvent::new_keyboard_event(source.clone(), code, true)
            .map_err(|()| EngineError::EventCreation)?;
        event.set_flags(flags);
        if modifier.is_some() {
            event.set_type(CGEventType::FlagsChanged);
        }
        down.push(event);
        keys.push((code, modifier));
    }
    let held_flags = flags;
    let mut up = Vec::new();
    for (code, modifier) in keys.into_iter().rev() {
        if let Some(modifier) = modifier {
            flags.remove(modifier);
        }
        let event = CGEvent::new_keyboard_event(source.clone(), code, false)
            .map_err(|()| EngineError::EventCreation)?;
        event.set_flags(flags);
        if modifier.is_some() {
            event.set_type(CGEventType::FlagsChanged);
        }
        up.push(event);
    }
    Ok((down, up, held_flags))
}

fn pointer_modifier_flags(
    state: &StoredObservation,
    app: &RunningApplication,
    delivery: KeyDelivery,
) -> CGEventFlags {
    if matches!(delivery, KeyDelivery::Background)
        && super::app_activation::frontmost_pid() != Some(app.pid)
        && matches!(
            state.background_modifier,
            super::BackgroundModifier::Command
        )
    {
        CGEventFlags::CGEventFlagCommand
    } else {
        CGEventFlags::empty()
    }
}
