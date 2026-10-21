    // D2 failure contracts, recorded before the key route:
    // - Validate control-key placement and a supported, non-secure focus before consuming the
    //   observation. An interior Return in a one-line non-grid field must send nothing.
    // - Prepare UTF-16 chunks at Unicode-scalar boundaries; a chunk never exceeds 20 units.
    //   No submitted text or prior text enters Debug, telemetry, error strings or progress.
    // - The observation is consumed once. Every posted down event has an up event even when a
    //   later checkpoint fails. After any post, never retry through AX, value or another key route.
    // - Check cancellation, operator state, intervention, foreground lease and target liveness
    //   before and between all steps. A post-dispatch failure has an unknown outcome.
    // - After Tab/Return, a passive bounded read must confirm a changed, editable, non-secure
    //   focus in the same window before any remaining text is posted. A late reader cannot write.
    // - A foreground lease is obtained before consumption and restores on every exit; background
    //   delivery never activates the target or uses the clipboard.
    // - Auto/background printable AppKit and Chromium stay on D1 AX/value routes. Explicit AX
    //   and value routes keep Tab/CR/LF literal. Auto/keys normalize CRLF and CR to LF.
    // - Replacement through keys requires readable prior content, the overwrite guard and a
    //   bounded exact whole-selection check; Cmd+A would reach a different target in some apps.
    // - Partial or unreadable results return unverified with numeric source-unit progress, a
    //   static post-read code and no successor authority. Counts never contain text fragments.

    pub(super) struct PreparedKeyTypeText {
        started: Instant,
        focused_id: String,
        target: ValidatedTarget,
        window: AXUIElement,
        plan: PreparedTypeKeyPlan,
        before: Option<String>,
        old_range: Option<TextRange>,
        selection: Option<TextRange>,
        previous_units: Option<usize>,
        focus_policy: TypeFocusPolicy,
        grid_cell: bool,
        grid_table: Option<AXUIElement>,
        route: TextDeliveryRoute,
        focus_events: Option<(CGEvent, CGEvent)>,
    }

    struct TypeKeyProgress {
        total_utf16_units: usize,
        posted_utf16_units: usize,
        confirmed_utf16_units: usize,
        segments_posted: usize,
        control_keys_posted: usize,
        focus_transitions: usize,
    }

    impl TypeKeyProgress {
        fn new(total_utf16_units: usize) -> Self {
            Self {
                total_utf16_units,
                posted_utf16_units: 0,
                confirmed_utf16_units: 0,
                segments_posted: 0,
                control_keys_posted: 0,
                focus_transitions: 0,
            }
        }
    }

    fn prepare_type_text_keys(
        state: &StoredObservation,
        options: &TypeTextOptions,
        focused: &ObservedElement,
        route: TextDeliveryRoute,
    ) -> Result<PreparedKeyTypeText, EngineError> {
        let started = Instant::now();
        let target = validated_target(state, &focused.id)?;
        if target.observed.focused != Some(true) {
            return Err(EngineError::ElementChanged);
        }
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        match type_key_secure(&target.element) {
            TypeSecureStatus::Secure => return Err(EngineError::SecureField),
            TypeSecureStatus::Unreadable => return Err(EngineError::AccessibilityRead(
                "focused text security status unavailable".to_string(),
            )),
            TypeSecureStatus::NonSecure => {}
        }
        if !type_key_editable(&target.element) {
            return Err(EngineError::ValueTargetUnsupported);
        }
        let app_kind = pointer_app_kind(&target.app);
        let focus_policy = if matches!(app_kind, PointerAppKind::Chromium)
            || target.observed.role.as_deref() == Some("AXLayoutArea")
        {
            TypeFocusPolicy::ObservedDescendant
        } else {
            TypeFocusPolicy::AppFocusedElement
        };
        if matches!(options.delivery, KeyDelivery::ForegroundLease) {
            if target.element.focused().ok().map(bool::from) != Some(true) {
                return Err(EngineError::ElementChanged);
            }
        } else {
            type_focus_for_policy(&target.element, target.app.pid, focus_policy)?;
        }
        let window = type_window_of(&target.element)
            .ok_or(EngineError::ElementIdentityUnavailable)?;
        if !type_observed_window_matches(state, focused, &window) {
            return Err(EngineError::ElementChanged);
        }
        let before = if target.observed.value_fingerprint.is_some() {
            let value = type_read_value(&target.element).ok_or(EngineError::ElementChanged)?;
            if target.observed.value_fingerprint != Some(type_value_fingerprint(&value)) {
                return Err(EngineError::ElementChanged);
            }
            Some(value)
        } else {
            None
        };
        let old_range = if let Some(observed) = target.observed.selected_text_range {
            let range = type_read_range(&target.element).ok_or(EngineError::ElementChanged)?;
            if observed != range {
                return Err(EngineError::ElementChanged);
            }
            Some(range)
        } else {
            None
        };
        if let (Some(value), Some(range)) = (before.as_deref(), old_range) {
            type_range_bytes(value, range)?;
        }
        let previous_units = before.as_deref().map(|value| value.encode_utf16().count());
        let selection = if options.mode == TypeTextMode::Replace {
            let value = before.as_deref().ok_or(EngineError::ReplaceUnsupported)?;
            old_range.ok_or(EngineError::ReplaceUnsupported)?;
            if !value.is_empty() && !options.overwrite {
                return Err(EngineError::WouldReplaceContent);
            }
            let attribute: AXAttribute<CFType> = AXAttribute::new(&CFString::from_static_string(kAXSelectedTextRangeAttribute));
            if target.element.is_settable(&attribute).ok() != Some(true) {
                return Err(EngineError::ReplaceUnsupported);
            }
            Some(TextRange { location: 0, length: previous_units.unwrap_or(0) })
        } else {
            old_range
        };
        let grid = type_key_grid_provenance(&target.element);
        let grid_cell = grid.is_cell;
        // Construct every down/up pair before authority consumption, so an allocation failure
        // cannot split a dispatched multi-segment plan.
        let plan = type_prepare_key_plan(type_key_plan(&options.text, route, grid_cell)?)?;
        let focus_events = (matches!(app_kind, PointerAppKind::Chromium)
            && matches!(options.delivery, KeyDelivery::Background)
            && super::focus::frontmost_pid() != Some(target.app.pid))
            .then(|| {
                synthetic_focus_events(
                    CGEventSource::new(CGEventSourceStateID::Private)
                        .map_err(|()| EngineError::EventCreation)?,
                    target.app.pid,
                )
            })
            .transpose()?;
        Ok(PreparedKeyTypeText {
            started,
            focused_id: focused.id.clone(),
            target,
            window,
            plan,
            before,
            old_range,
            selection,
            previous_units,
            focus_policy,
            grid_cell,
            grid_table: grid.table,
            route,
            focus_events,
        })
    }

    struct TypeKeyResultContext<'a> {
        state: &'a StoredObservation,
        options: &'a TypeTextOptions,
        focused_id: &'a str,
        route: TextDeliveryRoute,
        previous_units: Option<usize>,
        started: Instant,
        front_before: Option<i32>,
        synthetic_focus: bool,
    }

    impl TypeKeyResultContext<'_> {
        fn finish(
            &self,
            progress: &TypeKeyProgress,
            verified: bool,
            post_read_error: Option<&'static str>,
        ) -> ActionResult {
        let mut result = action_result(self.state.app.clone(), self.focused_id, "TypeTextKeys", self.started);
        result.key_route = Some(KeyRouteResult {
            route: match self.options.delivery {
                KeyDelivery::Background => KeyRoute::BackgroundEvent,
                KeyDelivery::ForegroundLease => KeyRoute::ForegroundSession,
            },
            menu_path: None,
            target_was_background: !self.state.app.active,
            frontmost_changed: self.front_before != super::focus::frontmost_pid(),
            synthetic_focus: self.synthetic_focus,
        });
        result.typing = Some(TypingResult {
            mode: self.options.mode,
            route: self.route,
            verified,
            verification: if verified { TypingVerification::Exact } else { TypingVerification::Unconfirmed },
            total_utf16_units: progress.total_utf16_units,
            posted_utf16_units: progress.posted_utf16_units,
            confirmed_utf16_units: progress.confirmed_utf16_units,
            segments_posted: progress.segments_posted,
            control_keys_posted: progress.control_keys_posted,
            focus_transitions: progress.focus_transitions,
            replaced: (self.options.mode == TypeTextMode::Replace)
                .then_some(ReplacedTextResult { previous_length: self.previous_units.unwrap_or(0) }),
        });
        result.post_read_error = post_read_error.map(str::to_string);
        result
        }
    }
