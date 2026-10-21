    struct TypeFocusSnapshot {
        element: AXUIElement,
        value: Option<String>,
        range: Option<TextRange>,
        grid_cell: bool,
        grid_table: Option<AXUIElement>,
    }

    // SAFETY: the retained AXUIElementRef is produced by a passive worker and transferred once
    // through the channel. Only the caller, after an in-deadline read and checkpoint, may post a
    // later key event. A late worker cannot reach that path.
    unsafe impl Send for TypeFocusSnapshot {}

    enum TypeFocusRead {
        Settled(TypeFocusSnapshot),
        NotMoved,
        Secure,
        Unconfirmed,
    }

    struct TypeRunProof {
        same_value: Option<String>,
        same_range: Option<TextRange>,
        new_editor_text: String,
        new_editor_allowed: bool,
    }

    enum TypeFocusReadRequest<'a> {
        Settle { baseline: Option<&'a AXUIElement>, run_proof: Option<TypeRunProof> },
        Recheck { element: &'a AXUIElement, value: Option<&'a str>, range: Option<TextRange> },
    }

    fn type_key_focus_matches(element: &AXUIElement, pid: i32) -> Result<(), EngineError> {
        let root = AXUIElement::application(pid);
        root.set_messaging_timeout(0.3)
            .map_err(|_| EngineError::ElementChanged)?;
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXFocusedUIElementAttribute));
        let app_focus = root.attribute(&attribute).ok()
            .and_then(|value| value.downcast::<AXUIElement>());
        if let Some(focus) = app_focus {
            let role = focus.role().ok().map(|role| role.to_string());
            if !matches!(role.as_deref(), Some("AXApplication" | "AXWindow" | "AXWebArea")) {
                // SAFETY: both AX references are retained for the comparison.
                if unsafe { CFEqual(focus.as_CFTypeRef(), element.as_CFTypeRef()) } != 0 {
                    return Ok(());
                }
                // Chromium may report a focused AXGroup above the focused editor.
                if role.as_deref() != Some("AXGroup") {
                    return Err(EngineError::ElementChanged);
                }
                let mut current = element.clone();
                for _ in 0..32 {
                    let Ok(parent) = current.parent() else { break };
                    if unsafe { CFEqual(focus.as_CFTypeRef(), parent.as_CFTypeRef()) } != 0 {
                        return (element.focused().ok().map(bool::from) == Some(true))
                            .then_some(())
                            .ok_or(EngineError::ElementChanged);
                    }
                    current = parent;
                }
                return Err(EngineError::ElementChanged);
            }
        }
        if element.focused().ok().map(bool::from) == Some(true) {
            Ok(())
        } else {
            Err(EngineError::ElementChanged)
        }
    }

    fn type_focus_for_policy(
        element: &AXUIElement,
        pid: i32,
        policy: TypeFocusPolicy,
    ) -> Result<(), EngineError> {
        match policy {
            TypeFocusPolicy::AppFocusedElement => type_focus_matches(element, pid),
            TypeFocusPolicy::ObservedDescendant => type_key_focus_matches(element, pid),
        }
    }

    fn type_window_of(element: &AXUIElement) -> Option<AXUIElement> {
        if let Ok(window) = element.window() {
            return Some(window);
        }
        let mut current = element.clone();
        for _ in 0..32 {
            let role = current.role().ok().map(|role| role.to_string());
            if matches!(role.as_deref(), Some("AXWindow" | "AXSheet")) {
                return Some(current);
            }
            current = current.parent().ok()?;
        }
        None
    }

    fn type_foreground_window_matches(pid: i32, window: &AXUIElement) -> bool {
        let root = AXUIElement::application(pid);
        let _ = root.set_messaging_timeout(0.3);
        root.focused_window().ok().is_some_and(|focused| {
            // SAFETY: both AX references are retained for the comparison.
            (unsafe { CFEqual(focused.as_CFTypeRef(), window.as_CFTypeRef()) }) != 0
        })
    }

    fn type_observed_window_matches(
        state: &StoredObservation,
        focused: &ObservedElement,
        window: &AXUIElement,
    ) -> bool {
        let mut parent = focused.parent_id.as_deref();
        for _ in 0..32 {
            let Some(id) = parent else { return false };
            let Some(row) = state.elements.iter().find(|row| row.id == id) else { return false };
            if matches!(row.role.as_deref(), Some("AXWindow" | "AXSheet")) {
                return stable_element_id(state.app.pid, window) == row.id;
            }
            parent = row.parent_id.as_deref();
        }
        false
    }

    struct TypeGridProvenance {
        is_cell: bool,
        table: Option<AXUIElement>,
    }

    fn type_key_grid_provenance(element: &AXUIElement) -> TypeGridProvenance {
        let none = || TypeGridProvenance { is_cell: false, table: None };
        let table_parent = |element: &AXUIElement| {
            let mut current = element.parent().ok()?;
            for _ in 0..4 {
                let role = current.role().ok().map(|role| role.to_string());
                if matches!(role.as_deref(), Some("AXTable" | "AXGrid")) {
                    return Some(current);
                }
                if matches!(role.as_deref(), Some("AXWindow" | "AXApplication")) {
                    return None;
                }
                current = current.parent().ok()?;
            }
            None
        };
        let role = element.role().ok().map(|role| role.to_string());
        if role.as_deref() == Some("AXCell") {
            return TypeGridProvenance { is_cell: true, table: table_parent(element) };
        }
        let Ok(parent) = element.parent() else { return none() };
        let parent_role = parent.role().ok().map(|role| role.to_string());
        if matches!(parent_role.as_deref(), Some("AXTable" | "AXGrid")) {
            return TypeGridProvenance { is_cell: true, table: Some(parent) };
        }
        let mut current = parent;
        for _ in 0..8 {
            let role = current.role().ok().map(|role| role.to_string());
            if role.as_deref() == Some("AXCell") {
                return TypeGridProvenance { is_cell: true, table: table_parent(&current) };
            }
            if matches!(role.as_deref(), Some("AXTable" | "AXGrid" | "AXWindow" | "AXApplication")) {
                return none();
            }
            let Ok(parent) = current.parent() else { return none() };
            current = parent;
        }
        none()
    }

    fn type_key_editable(element: &AXUIElement) -> bool {
        let role = element.role().ok().map(|role| role.to_string());
        matches!(role.as_deref(), Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "AXCell" | "AXLayoutArea"))
            || element.is_settable(&AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute)))
                .ok() == Some(true)
    }

    fn type_key_continuation_editable(element: &AXUIElement) -> bool {
        let role = element.role().ok().map(|role| role.to_string());
        matches!(role.as_deref(), Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField" | "AXCell"))
            || element.is_settable(&AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute)))
                .ok() == Some(true)
    }

    enum TypeSecureStatus {
        Secure,
        NonSecure,
        Unreadable,
    }

    fn type_key_secure(element: &AXUIElement) -> TypeSecureStatus {
        match element.subrole() {
            Ok(value) if value == kAXSecureTextFieldSubrole => TypeSecureStatus::Secure,
            Ok(_) => TypeSecureStatus::NonSecure,
            Err(accessibility::Error::Ax(code))
                if code == kAXErrorNoValue || code == kAXErrorAttributeUnsupported =>
            {
                TypeSecureStatus::NonSecure
            }
            Err(_) => TypeSecureStatus::Unreadable,
        }
    }

    fn type_app_focus(pid: i32, window: &AXUIElement, policy: TypeFocusPolicy, deadline: Instant) -> Option<AXUIElement> {
        let root = AXUIElement::application(pid);
        let _ = root.set_messaging_timeout(0.2);
        let attribute: AXAttribute<CFType> =
            AXAttribute::new(&CFString::from_static_string(kAXFocusedUIElementAttribute));
        let direct = root.attribute(&attribute).ok()
            .and_then(|value| value.downcast::<AXUIElement>());
        let mut descendant_root = None;
        if let Some(element) = direct {
            let role = element.role().ok().map(|role| role.to_string());
            if matches!(policy, TypeFocusPolicy::AppFocusedElement) {
                if !matches!(role.as_deref(), Some("AXApplication" | "AXWindow" | "AXWebArea")) {
                    return Some(element);
                }
            } else if !matches!(role.as_deref(), Some("AXApplication" | "AXWindow" | "AXWebArea"))
                && type_key_continuation_editable(&element)
            {
                return Some(element);
            } else if role.as_deref() == Some("AXGroup") {
                descendant_root = Some(element);
            } else if !matches!(role.as_deref(), Some("AXApplication" | "AXWindow" | "AXWebArea")) {
                // Never search past the actual concrete key target.
                return None;
            }
        }
        if matches!(policy, TypeFocusPolicy::AppFocusedElement) {
            return None;
        }
        let mut stack = vec![(descendant_root.unwrap_or_else(|| window.clone()), 0usize)];
        let mut seen = HashSet::new();
        let mut visited = 0usize;
        while let Some((element, depth)) = stack.pop() {
            if Instant::now() >= deadline || visited >= 2_000 { return None; }
            visited += 1;
            // SAFETY: the AX element stays retained through this hash call.
            if !seen.insert(unsafe { CFHash(element.as_CFTypeRef()) }) { continue; }
            let _ = element.set_messaging_timeout(0.15);
            let role = element.role().ok().map(|role| role.to_string());
            if !matches!(role.as_deref(), Some("AXApplication" | "AXWindow"))
                && element.focused().ok().map(bool::from) == Some(true)
                && type_key_continuation_editable(&element)
            {
                return Some(element);
            }
            if depth >= 16 { continue; }
            if let Ok(children) = element.children() {
                let children = children.iter().map(|child| child.clone()).collect::<Vec<_>>();
                for child in children.into_iter().rev() {
                    stack.push((child, depth + 1));
                }
            }
        }
        None
    }

    struct TypeFocusWorkerInput {
        pid: i32,
        window: PassiveTypeElement,
        request: TypeFocusWorkerRequest,
        policy: TypeFocusPolicy,
        deadline: Instant,
    }

    enum TypeFocusWorkerRequest {
        Settle { baseline: Option<PassiveTypeElement>, run_proof: Option<TypeRunProof> },
        Recheck { element: PassiveTypeElement, value: Option<String>, range: Option<TextRange> },
    }

    impl TypeFocusWorkerInput {
        fn read(self) -> TypeFocusRead {
            match self.request {
                TypeFocusWorkerRequest::Recheck { element, value, range } => type_focus_recheck_passive(
                    self.pid, &self.window.0, &element.0, value.as_deref(), range,
                    self.policy, self.deadline,
                ),
                TypeFocusWorkerRequest::Settle { baseline, run_proof } => type_focus_settle_passive(
                    self.pid, &self.window.0, baseline.as_ref().map(|value| &value.0),
                    run_proof.as_ref(), self.policy, self.deadline,
                ),
            }
        }
    }

    fn type_focus_read(
        pid: i32,
        window: &AXUIElement,
        request: TypeFocusReadRequest<'_>,
        policy: TypeFocusPolicy,
        duration: Duration,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<TypeFocusRead, EngineError> {
        type_dispatched_checkpoint(pid, checkpoint)?;
        let deadline = Instant::now() + duration;
        // Give the passive reader one polling interval to return a stable no-move verdict
        // before the caller's hard wall. A hung AX read still yields unconfirmed at the wall.
        let read_deadline = deadline.checked_sub(Duration::from_millis(25)).unwrap_or(deadline);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            return Ok(TypeFocusRead::Unconfirmed);
        };
        let input = TypeFocusWorkerInput {
            pid,
            window: PassiveTypeElement(window.clone()),
            request: match request {
                TypeFocusReadRequest::Settle { baseline, run_proof } => TypeFocusWorkerRequest::Settle {
                    baseline: baseline.map(|element| PassiveTypeElement(element.clone())),
                    run_proof,
                },
                TypeFocusReadRequest::Recheck { element, value, range } => TypeFocusWorkerRequest::Recheck {
                    element: PassiveTypeElement(element.clone()),
                    value: value.map(str::to_string),
                    range,
                },
            },
            policy,
            deadline: read_deadline,
        };
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-focus-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                let result = input.read();
                let _ = sender.send(result);
            });
        if spawned.is_err() {
            type_dispatched_checkpoint(pid, checkpoint)?;
            return Ok(TypeFocusRead::Unconfirmed);
        }
        loop {
            type_dispatched_checkpoint(pid, checkpoint)?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { return Ok(TypeFocusRead::Unconfirmed); }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    type_dispatched_checkpoint(pid, checkpoint)?;
                    return if Instant::now() < deadline { Ok(result) }
                        else { Ok(TypeFocusRead::Unconfirmed) };
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Ok(TypeFocusRead::Unconfirmed);
                }
            }
        }
    }

    fn type_focus_settle_passive(
        pid: i32,
        window: &AXUIElement,
        baseline: Option<&AXUIElement>,
        run_proof: Option<&TypeRunProof>,
        policy: TypeFocusPolicy,
        deadline: Instant,
    ) -> TypeFocusRead {
        let mut saw_change = false;
        let mut saw_baseline = false;
        let mut quiet_candidate: Option<(AXUIElement, Instant)> = None;
        loop {
            if Instant::now() >= deadline {
                return if baseline.is_some() && saw_baseline && !saw_change { TypeFocusRead::NotMoved }
                    else { TypeFocusRead::Unconfirmed };
            }
            if let Some(element) = type_app_focus(pid, window, policy, deadline) {
                let changed = baseline.is_none_or(|old| {
                    // SAFETY: both AX references are retained for the comparison.
                    (unsafe { CFEqual(old.as_CFTypeRef(), element.as_CFTypeRef()) }) == 0
                });
                if !changed {
                    saw_baseline = true;
                }
                if changed || run_proof.is_some() {
                    saw_change = true;
                    match type_key_secure(&element) {
                        TypeSecureStatus::Secure => return TypeFocusRead::Secure,
                        TypeSecureStatus::Unreadable => return TypeFocusRead::Unconfirmed,
                        TypeSecureStatus::NonSecure => {}
                    }
                    if element.enabled().ok().map(bool::from) != Some(true) {
                        return TypeFocusRead::Unconfirmed;
                    }
                    let same_window = type_window_of(&element).is_some_and(|candidate| {
                        // SAFETY: both AX references are retained for the comparison.
                        (unsafe { CFEqual(candidate.as_CFTypeRef(), window.as_CFTypeRef()) }) != 0
                    });
                    if same_window && type_key_continuation_editable(&element) {
                        let value = type_read_value(&element);
                        let range = type_read_range(&element);
                        let proved = run_proof.is_none_or(|proof| {
                            if changed {
                                let role = element.role().ok().map(|role| role.to_string());
                                proof.new_editor_allowed
                                    && role.as_deref() == Some("AXTextArea")
                                    && value.as_deref() == Some(proof.new_editor_text.as_str())
                                    && range == Some(TextRange {
                                        location: proof.new_editor_text.encode_utf16().count(),
                                        length: 0,
                                    })
                            } else {
                                value.as_deref() == proof.same_value.as_deref()
                                    && range == proof.same_range
                                    && proof.same_value.is_some()
                                    && proof.same_range.is_some()
                            }
                        });
                        if proved && Instant::now() < deadline {
                            let confirmed_quiet = quiet_candidate.as_ref().is_some_and(|(prior, since)| {
                                (unsafe { CFEqual(prior.as_CFTypeRef(), element.as_CFTypeRef()) }) != 0
                                    && since.elapsed() >= Duration::from_millis(75)
                            });
                            if confirmed_quiet {
                                let grid = type_key_grid_provenance(&element);
                                if Instant::now() < deadline {
                                    return TypeFocusRead::Settled(TypeFocusSnapshot {
                                        element, value, range,
                                        grid_cell: grid.is_cell,
                                        grid_table: grid.table,
                                    });
                                }
                            } else if !quiet_candidate.as_ref().is_some_and(|(prior, _)| {
                                (unsafe { CFEqual(prior.as_CFTypeRef(), element.as_CFTypeRef()) }) != 0
                            }) {
                                quiet_candidate = Some((element.clone(), Instant::now()));
                            }
                        } else {
                            quiet_candidate = None;
                        }
                    } else {
                        quiet_candidate = None;
                    }
                } else {
                    quiet_candidate = None;
                }
            } else {
                quiet_candidate = None;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { continue; }
            std::thread::sleep(remaining.min(Duration::from_millis(20)));
        }
    }
