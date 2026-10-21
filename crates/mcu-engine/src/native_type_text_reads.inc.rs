    struct PassiveValidatedTypeTarget(ValidatedTarget);

    // SAFETY: the retained AXUIElementRef in ValidatedTarget can cross threads. The worker
    // performs only AX reads and returns the target to the caller; it has no text, selection,
    // observation-store or lease write authority. A late send is discarded with the receiver.
    unsafe impl Send for PassiveValidatedTypeTarget {}

    fn type_post_consume_target(
        state: &StoredObservation,
        element_id: &str,
        before: &str,
        old_range: TextRange,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ValidatedTarget, EngineError> {
        let pid = state.app.pid;
        type_dispatched_checkpoint(pid, checkpoint)?;
        let deadline = Instant::now() + Duration::from_millis(1_300);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            type_dispatched_checkpoint(pid, checkpoint)?;
            return Err(EngineError::TypeTextOutcomeUnknown);
        };
        let state = state.clone();
        let element_id = element_id.to_string();
        let before = before.to_string();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-prewrite-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                // All work here is passive. In particular, the worker never consumes or
                // publishes an observation and cannot dispatch the eventual AX write.
                let result = type_post_consume_target_passive(
                    &state,
                    &element_id,
                    &before,
                    old_range,
                    deadline,
                )
                .map(PassiveValidatedTypeTarget);
                let _ = sender.send(result);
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

    fn type_post_consume_target_passive(
        state: &StoredObservation,
        element_id: &str,
        before: &str,
        old_range: TextRange,
        deadline: Instant,
    ) -> Result<ValidatedTarget, EngineError> {
        let target = validated_target(state, element_id)
            .map_err(|_| EngineError::TypeTextOutcomeUnknown)?;
        if Instant::now() >= deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let pid = state.app.pid;
        let identity_matches = target.observed.focused == Some(true)
            && type_focus_matches(&target.element, pid).is_ok();
        if !identity_matches || Instant::now() >= deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let current_value = type_read_value(&target.element);
        if Instant::now() >= deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let unchanged = current_value.as_deref() == Some(before)
            && current_value.as_deref().map(type_value_fingerprint)
                == target.observed.value_fingerprint
            && type_read_range(&target.element) == Some(old_range);
        if !unchanged || Instant::now() >= deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        Ok(target)
    }

    struct PassiveTypeElement(AXUIElement);

    // SAFETY: AXUIElementRef is an immutable retained Core Foundation reference, and macOS AX
    // reads are thread-safe. This wrapper is moved to a worker that performs only reads; it has
    // no reference to the observation store, lease, or any AX write path.
    unsafe impl Send for PassiveTypeElement {}

    impl PassiveTypeElement {
        fn verify(self, pid: i32, expected: &str, selection: TextRange, deadline: Instant) -> bool {
            loop {
                if Instant::now() >= deadline {
                    return false;
                }
                if type_focus_matches(&self.0, pid).is_ok() {
                    if Instant::now() >= deadline {
                        return false;
                    }
                    if type_read_value(&self.0).as_deref() == Some(expected) {
                        if Instant::now() >= deadline {
                            return false;
                        }
                        if type_read_range(&self.0) == Some(selection) {
                            return Instant::now() < deadline;
                        }
                    }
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
    ) -> Result<bool, EngineError> {
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        let deadline = Instant::now() + Duration::from_millis(900);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            return if process_terminated(pid) {
                Err(EngineError::AppTerminatedDuringInput)
            } else {
                Ok(false)
            };
        };
        // This changes only the caller's AX messaging timeout, not the target app's text.
        let _ = element.set_messaging_timeout(0.25);
        let target = PassiveTypeElement(element.clone());
        let expected = expected.to_string();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("mcu-type-readback-ax".to_string())
            .spawn(move || {
                let _permit = permit;
                let verified = target.verify(pid, &expected, selection, deadline);
                let _ = sender.send(verified);
            });
        if spawned.is_err() {
            return if process_terminated(pid) {
                Err(EngineError::AppTerminatedDuringInput)
            } else {
                Ok(false)
            };
        }
        loop {
            if process_terminated(pid) {
                return Err(EngineError::AppTerminatedDuringInput);
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(false);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(verified) => {
                    if process_terminated(pid) {
                        return Err(EngineError::AppTerminatedDuringInput);
                    }
                    return Ok(verified && Instant::now() < deadline);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return if process_terminated(pid) {
                        Err(EngineError::AppTerminatedDuringInput)
                    } else {
                        Ok(false)
                    };
                }
            }
        }
    }
