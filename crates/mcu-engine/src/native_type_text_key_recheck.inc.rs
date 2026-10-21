    fn type_focus_recheck_passive(
        pid: i32,
        window: &AXUIElement,
        expected: &AXUIElement,
        expected_value: Option<&str>,
        expected_range: Option<TextRange>,
        policy: TypeFocusPolicy,
        deadline: Instant,
    ) -> TypeFocusRead {
        if Instant::now() >= deadline {
            return TypeFocusRead::Unconfirmed;
        }
        // A prior transition already survived the quiet window. Recheck its exact candidate
        // once, immediately before posting another key; never accept a different focus.
        let Some(element) = type_app_focus(pid, window, policy, deadline) else {
            return TypeFocusRead::Unconfirmed;
        };
        if (unsafe { CFEqual(element.as_CFTypeRef(), expected.as_CFTypeRef()) }) == 0 {
            return TypeFocusRead::Unconfirmed;
        }
        match type_key_secure(&element) {
            TypeSecureStatus::Secure => return TypeFocusRead::Secure,
            TypeSecureStatus::Unreadable => return TypeFocusRead::Unconfirmed,
            TypeSecureStatus::NonSecure => {}
        }
        if element.enabled().ok().map(bool::from) != Some(true)
            || !type_key_continuation_editable(&element)
            || !type_window_of(&element).is_some_and(|candidate| {
                (unsafe { CFEqual(candidate.as_CFTypeRef(), window.as_CFTypeRef()) }) != 0
            })
        {
            return TypeFocusRead::Unconfirmed;
        }
        let value = type_read_value(&element);
        let range = type_read_range(&element);
        if expected_value.is_some_and(|prior| value.as_deref() != Some(prior))
            || expected_range.is_some_and(|prior| range != Some(prior)) {
            return TypeFocusRead::Unconfirmed;
        }
        let grid = type_key_grid_provenance(&element);
        if Instant::now() >= deadline {
            return TypeFocusRead::Unconfirmed;
        }
        TypeFocusRead::Settled(TypeFocusSnapshot {
            element, value, range, grid_cell: grid.is_cell, grid_table: grid.table,
        })
    }
