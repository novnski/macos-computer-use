std::thread_local! {
    static DIRECT_FOREGROUND_PREPARE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(super) fn with_direct_foreground_prepare<T>(enabled: bool, run: impl FnOnce() -> T) -> T {
    struct Restore(bool);
    impl Drop for Restore {
        fn drop(&mut self) {
            DIRECT_FOREGROUND_PREPARE.set(self.0);
        }
    }
    let _restore = Restore(DIRECT_FOREGROUND_PREPARE.replace(enabled));
    run()
}

fn typing_foreground_trusted(delivery: KeyDelivery) -> bool {
    matches!(delivery, KeyDelivery::ForegroundLease)
        || DIRECT_FOREGROUND_PREPARE.get()
        || super::foreground_auto_direct()
}

fn typing_effective_delivery(delivery: KeyDelivery) -> KeyDelivery {
    if typing_foreground_trusted(delivery) {
        KeyDelivery::ForegroundLease
    } else {
        delivery
    }
}

pub(super) fn prepared_type_text_uses_keys(prepared: &SendPreparedTypeText) -> bool {
    matches!(&prepared.0, PreparedTypeText::Keys(_))
}

pub(super) fn foreground_pointer_lease_needed(
    state: &StoredObservation,
    wire: &serde_json::Value,
    control: &RequestControl,
) -> Result<bool, EngineError> {
    let compatibility = wire["method"] == "compatibility_action";
    let args = if compatibility { &wire["operation"] } else { wire };
    let operation = if compatibility {
        args["kind"].as_str()
    } else {
        args["method"].as_str()
    };
    // Foreground hover uses the hardware cursor, even when the app is already in front.
    if matches!(operation, Some("hover" | "move_pointer")) {
        return Ok(true);
    }
    if !matches!(operation, Some("click" | "scroll" | "drag" | "context_menu"))
        || !cached_input_policy(&state.app)?.global_pointer
    {
        return Ok(false);
    }
    let id = if compatibility {
        match wire["target"]["kind"].as_str() {
            Some("element") => wire["target"]["elementId"].as_str().map(str::to_string),
            Some("focused") => Some(focused_target_id(state, control)?),
            _ => None,
        }
    } else {
        args["elementId"].as_str().map(str::to_string)
    };
    let row = id
        .as_ref()
        .and_then(|id| state.elements.iter().find(|row| &row.id == id));
    if operation == Some("context_menu") {
        let listed =
            row.is_some_and(|row| row.actions.iter().any(|action| action == "AXShowMenu"));
        // An explicit show_menu never uses the pointer, whether or not the row read its actions.
        let method = &args["menuMethod"];
        return Ok(method == "right_click" || (method != "show_menu" && !listed));
    }
    if operation != Some("click") {
        return Ok(true);
    }
    let simple = args["button"].as_str().unwrap_or("left") == "left"
        && args["count"].as_u64().unwrap_or(1) == 1
        && args["durationMs"].as_u64().unwrap_or(0) == 0
        && args["key"].is_null();
    let Some(row) = row.filter(|_| simple) else {
        return Ok(true);
    };
    if row.actions.iter().any(|action| action == "AXPress") {
        return Ok(false);
    }
    if !matches!(
        row.role.as_deref(),
        Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "AXCell")
    ) {
        return Ok(true);
    }
    let id = row.id.clone();
    let pid = state.app.pid;
    let focusable = system_passive_read(control, Duration::from_millis(200), move |control| {
        let element = wait_retained_element(pid, &id).ok_or(EngineError::ElementChanged)?;
        element
            .set_messaging_timeout(system_action_timeout(control, 0.1)?)
            .map_err(|_| EngineError::ActionPreparation("focus preflight timeout".into()))?;
        element
            .is_settable(&AXAttribute::<CFType>::new(&CFString::from_static_string(
                "AXFocused",
            )))
            .map_err(|_| {
                EngineError::ActionPreparation("focused capability unavailable".into())
            })
    })?;
    Ok(!focusable)
}
