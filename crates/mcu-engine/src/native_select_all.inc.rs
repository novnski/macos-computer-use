pub(super) struct PreparedSelectAll {
    target: ValidatedTarget,
    value: CFType,
    expected: TextRange,
    started: Instant,
}

fn prepare_select_all_inner(
    state: &StoredObservation,
    element_id: &str,
) -> Result<Option<PreparedSelectAll>, EngineError> {
    let target = validated_target(state, element_id)?;
    match type_key_secure(&target.element) {
        TypeSecureStatus::Secure => return Err(EngineError::SecureField),
        TypeSecureStatus::Unreadable => {
            return Err(EngineError::AccessibilityRead(
                "focused selection security unavailable".into(),
            ));
        }
        TypeSecureStatus::NonSecure => {}
    }
    let attribute =
        AXAttribute::<CFType>::new(&CFString::from_static_string("AXSelectedTextRange"));
    if !target.element.is_settable(&attribute).unwrap_or(false) {
        return Ok(None);
    }
    let units = type_read_value(&target.element)
        .map(|value| value.encode_utf16().count())
        .or_else(|| {
            target
                .element
                .attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                    "AXNumberOfCharacters",
                )))
                .ok()
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|value| value.to_i64())
                .and_then(|value| usize::try_from(value).ok())
        });
    let Some(units) = units.filter(|units| *units <= isize::MAX as usize) else {
        return Ok(None);
    };
    let range = CFRange {
        location: 0,
        length: units as isize,
    };
    let raw = unsafe { AXValueCreate(kAXValueTypeCFRange, (&raw const range).cast()) };
    if raw.is_null() {
        return Err(EngineError::ActionPreparation("select_all_range".into()));
    }
    let value = unsafe { CFType::wrap_under_create_rule(raw.cast()) };
    Ok(Some(PreparedSelectAll {
        target,
        value,
        expected: TextRange {
            location: 0,
            length: units,
        },
        started: Instant::now(),
    }))
}

// SAFETY: one-way transfer of immutable owned AX proxies and an AXValue containing only
// a CFRange. The passive worker neither writes, consumes authority, nor retains a shared
// mutation reference after sending. This does not make arbitrary CF/AppKit objects Send.
unsafe impl Send for PreparedSelectAll {}

pub(super) fn prepare_select_all(
    state: &StoredObservation,
    id: &str,
    control: &RequestControl,
) -> Result<Option<PreparedSelectAll>, EngineError> {
    let state = state.clone();
    let id = id.to_string();
    system_passive_read(control, Duration::from_millis(1500), move |_| {
        prepare_select_all_inner(&state, &id)
    })
}

pub(super) fn execute_select_all(
    state: &StoredObservation,
    prepared: PreparedSelectAll,
    control: &RequestControl,
    consume: impl FnOnce() -> Result<(), EngineError>,
    checkpoint: impl Fn() -> Result<(), EngineError>,
) -> Result<ActionResult, EngineError> {
    consume()?;
    checkpoint()
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    let current = prepare_select_all(state, &prepared.target.observed.id, control)
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?
        .filter(|current| current.expected == prepared.expected)
        .ok_or_else(|| {
            EngineError::AccessibilityActionOutcomeUnknown("select_all_target_changed".into())
        })?
        .target;
    type_focus_matches(&current.element, current.app.pid)
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    checkpoint()
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
    current
        .element
        .set_attribute(
            &AXAttribute::<CFType>::new(&CFString::from_static_string("AXSelectedTextRange")),
            prepared.value,
        )
        .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.to_string()))?;
    let deadline = Instant::now() + Duration::from_millis(500);
    loop {
        checkpoint()
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
        if type_read_range(&current.element) == Some(prepared.expected) {
            return Ok(action_result(
                current.app,
                &current.observed.id,
                "AXSelectAll",
                prepared.started,
            ));
        }
        if Instant::now() >= deadline {
            return Err(EngineError::AccessibilityActionOutcomeUnknown(
                "select_all_readback_unconfirmed".into(),
            ));
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}
