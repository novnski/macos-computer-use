    #[derive(Clone, Copy)]
    enum TypeFocusPolicy {
        AppFocusedElement,
        ObservedDescendant,
    }

    struct PassiveValidatedTypeTarget(ValidatedTarget);

    // SAFETY: the retained AXUIElementRef in ValidatedTarget can cross threads. The worker
    // performs only AX reads and returns the target to the caller; it has no text, selection,
    // observation-store or lease write authority. A late send is discarded with the receiver.
    unsafe impl Send for PassiveValidatedTypeTarget {}

    struct TypePreconsumeKeyInput {
        state: StoredObservation,
        focused_id: String,
        prior: PassiveTypeElement,
        window: PassiveTypeElement,
        before: Option<String>,
        range: Option<TextRange>,
        focus_policy: TypeFocusPolicy,
        foreground: bool,
        deadline: Instant,
    }

    impl TypePreconsumeKeyInput {
        fn read(self) -> Result<PassiveValidatedTypeTarget, EngineError> {
            let pid = self.state.app.pid;
            let refreshed = validated_target(&self.state, &self.focused_id)
                .map_err(|_| EngineError::ElementChanged)?;
            if Instant::now() >= self.deadline {
                return Err(type_key_preflight_unavailable());
            }
            if refreshed.observed.secure {
                return Err(EngineError::SecureField);
            }
            match type_key_secure(&refreshed.element) {
                TypeSecureStatus::Secure => return Err(EngineError::SecureField),
                TypeSecureStatus::Unreadable => return Err(type_key_preflight_unavailable()),
                TypeSecureStatus::NonSecure => {}
            }
            let same_target = (unsafe {
                CFEqual(refreshed.element.as_CFTypeRef(), self.prior.0.as_CFTypeRef())
            }) != 0;
            let same_window = type_window_of(&refreshed.element).is_some_and(|current| {
                (unsafe { CFEqual(current.as_CFTypeRef(), self.window.0.as_CFTypeRef()) }) != 0
            });
            if !same_target || !same_window
                || type_focus_for_policy(&refreshed.element, pid, self.focus_policy).is_err()
                || (self.foreground && !type_foreground_window_matches(pid, &self.window.0))
                || self.before.as_deref().is_some_and(|value| {
                    type_read_value(&refreshed.element).as_deref() != Some(value)
                })
                || self.range.is_some_and(|range| type_read_range(&refreshed.element) != Some(range))
            {
                return Err(EngineError::ElementChanged);
            }
            if Instant::now() >= self.deadline {
                return Err(type_key_preflight_unavailable());
            }
            Ok(PassiveValidatedTypeTarget(refreshed))
        }
    }

    fn type_key_preflight_unavailable() -> EngineError {
        EngineError::ActionPreparation("focused text preflight did not finish before its deadline".to_string())
    }

    struct TypePreconsumeKeyExpectation<'a> {
        focused_id: &'a str,
        prior: &'a AXUIElement,
        window: &'a AXUIElement,
        before: Option<&'a str>,
        range: Option<TextRange>,
        focus_policy: TypeFocusPolicy,
        foreground: bool,
    }

    fn type_preconsume_key_target(
        state: &StoredObservation,
        expectation: TypePreconsumeKeyExpectation<'_>,
        before_dispatch: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ValidatedTarget, EngineError> {
        before_dispatch()?;
        let pid = state.app.pid;
        if process_terminated(pid) {
            return Err(EngineError::ApplicationNotFound);
        }
        let deadline = Instant::now() + Duration::from_millis(1_300);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            return Err(type_key_preflight_unavailable());
        };
        let input = TypePreconsumeKeyInput {
            state: state.clone(),
            focused_id: expectation.focused_id.to_string(),
            prior: PassiveTypeElement(expectation.prior.clone()),
            window: PassiveTypeElement(expectation.window.clone()),
            before: expectation.before.map(str::to_string),
            range: expectation.range,
            focus_policy: expectation.focus_policy,
            foreground: expectation.foreground,
            deadline,
        };
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-lease-preflight-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                let _ = sender.send(input.read());
            });
        if spawned.is_err() {
            before_dispatch()?;
            return Err(type_key_preflight_unavailable());
        }
        loop {
            before_dispatch()?;
            if process_terminated(pid) {
                return Err(EngineError::ApplicationNotFound);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(type_key_preflight_unavailable());
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    before_dispatch()?;
                    if process_terminated(pid) {
                        return Err(EngineError::ApplicationNotFound);
                    }
                    if Instant::now() >= deadline {
                        return Err(type_key_preflight_unavailable());
                    }
                    return result.map(|target| target.0);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    before_dispatch()?;
                    return Err(type_key_preflight_unavailable());
                }
            }
        }
    }

    struct TypePostconsumeExpectation<'a> {
        element_id: &'a str,
        before: Option<&'a str>,
        range: Option<TextRange>,
        focus_policy: TypeFocusPolicy,
        window: Option<&'a AXUIElement>,
        foreground: bool,
    }

    struct TypePostconsumeInput {
        state: StoredObservation,
        element_id: String,
        before: Option<String>,
        range: Option<TextRange>,
        focus_policy: TypeFocusPolicy,
        window: Option<PassiveTypeElement>,
        foreground: bool,
        deadline: Instant,
    }

    impl TypePostconsumeInput {
        fn read(self) -> Result<PassiveValidatedTypeTarget, EngineError> {
            type_post_consume_target_passive(&self).map(PassiveValidatedTypeTarget)
        }
    }

    fn type_post_consume_target(
        state: &StoredObservation,
        expectation: TypePostconsumeExpectation<'_>,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ValidatedTarget, EngineError> {
        let pid = state.app.pid;
        type_dispatched_checkpoint(pid, checkpoint)?;
        let deadline = Instant::now() + Duration::from_millis(1_300);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            type_dispatched_checkpoint(pid, checkpoint)?;
            return Err(EngineError::TypeTextOutcomeUnknown);
        };
        let input = TypePostconsumeInput {
            state: state.clone(),
            element_id: expectation.element_id.to_string(),
            before: expectation.before.map(str::to_string),
            range: expectation.range,
            focus_policy: expectation.focus_policy,
            window: expectation.window.map(|window| PassiveTypeElement(window.clone())),
            foreground: expectation.foreground,
            deadline,
        };
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-prewrite-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                // All work here is passive. In particular, the worker never consumes or
                // publishes an observation and cannot dispatch the eventual AX write.
                let _ = sender.send(input.read());
            });
        if spawned.is_err() {
            type_dispatched_checkpoint(pid, checkpoint)?;
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        loop {
            type_dispatched_checkpoint(pid, checkpoint)?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(EngineError::TypeTextOutcomeUnknown);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    type_dispatched_checkpoint(pid, checkpoint)?;
                    if Instant::now() >= deadline {
                        return Err(EngineError::TypeTextOutcomeUnknown);
                    }
                    return result.map(|target| target.0);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    type_dispatched_checkpoint(pid, checkpoint)?;
                    return Err(EngineError::TypeTextOutcomeUnknown);
                }
            }
        }
    }

    fn type_post_consume_target_passive(input: &TypePostconsumeInput) -> Result<ValidatedTarget, EngineError> {
        let target = validated_target(&input.state, &input.element_id)
            .map_err(|_| EngineError::TypeTextOutcomeUnknown)?;
        if input.window.is_some()
            && !matches!(type_key_secure(&target.element), TypeSecureStatus::NonSecure)
        {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        if Instant::now() >= input.deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let pid = input.state.app.pid;
        let identity_matches = target.observed.focused == Some(true)
            && match input.focus_policy {
                TypeFocusPolicy::AppFocusedElement => type_focus_matches(&target.element, pid).is_ok(),
                TypeFocusPolicy::ObservedDescendant => type_key_focus_matches(&target.element, pid).is_ok(),
            };
        if !identity_matches || Instant::now() >= input.deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let value_matches = input.before.as_deref().is_none_or(|before| {
            let current_value = type_read_value(&target.element);
            current_value.as_deref() == Some(before)
                && current_value.as_deref().map(type_value_fingerprint)
                    == target.observed.value_fingerprint
        });
        if Instant::now() >= input.deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let range_matches = input.range.is_none_or(|range| type_read_range(&target.element) == Some(range));
        let window_matches = input.window.as_ref().is_none_or(|expected| {
            type_window_of(&target.element).is_some_and(|current| {
                (unsafe { CFEqual(current.as_CFTypeRef(), expected.0.as_CFTypeRef()) }) != 0
            })
        });
        let foreground_matches = !input.foreground || input.window.as_ref().is_some_and(|window| {
            type_foreground_window_matches(pid, &window.0)
                && type_focus_for_policy(&target.element, pid, input.focus_policy).is_ok()
        });
        let unchanged = value_matches && range_matches && window_matches && foreground_matches;
        if !unchanged || Instant::now() >= input.deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        Ok(target)
    }

    struct PassiveTypeElement(AXUIElement);

    // SAFETY: AXUIElementRef is an immutable retained Core Foundation reference, and macOS AX
    // reads are thread-safe. This wrapper is moved to a worker that performs only reads; it has
    // no reference to the observation store, lease, or any AX write path.
    unsafe impl Send for PassiveTypeElement {}

    struct TypeEditComparison<'a> {
        prior: Option<&'a str>,
        changed: &'a std::sync::atomic::AtomicBool,
        strict_sample: bool,
        difference: Option<&'a std::sync::Mutex<Option<serde_json::Value>>>,
    }

    impl PassiveTypeElement {
        fn verify(
            self,
            pid: i32,
            expected: &str,
            selection: TextRange,
            focus_policy: TypeFocusPolicy,
            deadline: Instant,
            comparison: TypeEditComparison<'_>,
        ) -> bool {
            let TypeEditComparison { prior, changed, strict_sample, difference } = comparison;
            loop {
                if Instant::now() >= deadline {
                    return false;
                }
                let focus_matches = match focus_policy {
                    TypeFocusPolicy::AppFocusedElement => type_focus_matches(&self.0, pid).is_ok(),
                    TypeFocusPolicy::ObservedDescendant => type_key_focus_matches(&self.0, pid).is_ok(),
                };
                if focus_matches {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    if !matches!(type_key_secure(&self.0), TypeSecureStatus::NonSecure) {
                        return false;
                    }
                    let actual = type_read_value(&self.0);
                    // A target that became secure while AX was answering never exposes text.
                    if !matches!(type_key_secure(&self.0), TypeSecureStatus::NonSecure) {
                        return false;
                    }
                    if Instant::now() >= deadline {
                        return false;
                    }
                    let mismatch = actual.as_deref().is_some_and(|value| value != expected && (strict_sample || prior.is_some_and(|prior| value != prior)));
                    if mismatch && let (Some(actual), Some(destination)) = (actual.as_deref(), difference) {
                        let detail = type_text_difference(expected, actual);
                        *destination.lock().expect("type difference") = Some(detail);
                    }
                    changed.store(mismatch, std::sync::atomic::Ordering::Release);
                    if actual.as_deref() == Some(expected) {
                        if Instant::now() >= deadline {
                            return false;
                        }
                        if type_read_range(&self.0) == Some(selection) {
                            return Instant::now() < deadline;
                        }
                    }
                    if strict_sample {
                        return false;
                    }
                } else if strict_sample {
                    return false;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                std::thread::sleep(Duration::from_millis(25).min(remaining));
            }
        }
    }

    fn type_verify_edit(
        element: &AXUIElement,
        pid: i32,
        expected: &str,
        selection: TextRange,
        focus_policy: TypeFocusPolicy,
    ) -> Result<bool, EngineError> {
        type_verify_edit_result_mode(element, pid, expected, selection, focus_policy, None, (false, false)).map(|result| result.verified)
    }

    struct TypeEditVerification {
        verified: bool,
        changed: bool,
        difference: Option<serde_json::Value>,
    }

    fn type_verify_edit_result_mode(
        element: &AXUIElement,
        pid: i32,
        expected: &str,
        selection: TextRange,
        focus_policy: TypeFocusPolicy,
        prior: Option<&str>,
        mode: (bool, bool),
    ) -> Result<TypeEditVerification, EngineError> {
        let (strict_sample, capture_difference) = mode;
        let changed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let difference = std::sync::Arc::new(std::sync::Mutex::new(None));
        let finish = |verified| TypeEditVerification {
            verified,
            changed: !verified && changed.load(std::sync::atomic::Ordering::Acquire),
            difference: if verified { None } else { difference.lock().ok().and_then(|value| value.clone()) },
        };
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        let deadline = Instant::now() + Duration::from_millis(900);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            return if process_terminated(pid) {
                Err(EngineError::AppTerminatedDuringInput)
            } else {
                Ok(finish(false))
            };
        };
        // This changes only the caller's AX messaging timeout, not the target app's text.
        let _ = element.set_messaging_timeout(0.25);
        let target = PassiveTypeElement(element.clone());
        let expected = expected.to_string();
        let prior = prior.map(str::to_string);
        let changed_readback = changed.clone();
        let difference_readback = difference.clone();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-readback-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                let verified = target.verify(pid, &expected, selection, focus_policy, deadline, TypeEditComparison {
                    prior: prior.as_deref(), changed: &changed_readback, strict_sample,
                    difference: capture_difference.then_some(&*difference_readback),
                });
                let _ = sender.send(verified);
            });
        if spawned.is_err() {
            return if process_terminated(pid) {
                Err(EngineError::AppTerminatedDuringInput)
            } else {
                Ok(finish(false))
            };
        }
        loop {
            if process_terminated(pid) {
                return Err(EngineError::AppTerminatedDuringInput);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(finish(false));
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(verified) => {
                    if process_terminated(pid) {
                        return Err(EngineError::AppTerminatedDuringInput);
                    }
                    return Ok(finish(verified && Instant::now() < deadline));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return if process_terminated(pid) {
                        Err(EngineError::AppTerminatedDuringInput)
                    } else {
                        Ok(finish(false))
                    };
                }
            }
        }
    }
