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
        diagnostic_stage: std::sync::Arc<std::sync::atomic::AtomicU8>,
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
        let diagnostic_started = Instant::now();
        let diagnostic_stage = std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0));
        let report = |outcome: &'static str| {
            let Some(telemetry) = TYPE_TEXT_STAGE_TELEMETRY.get() else { return };
            if TYPE_TEXT_STAGE_COUNT.try_update(
                std::sync::atomic::Ordering::AcqRel,
                std::sync::atomic::Ordering::Acquire,
                |count| (count < 128).then_some(count + 1),
            ).is_err() {
                return;
            }
            telemetry.event(mcu_telemetry::Level::Info, "type_text_prewrite", None)
                .label("outcome", mcu_telemetry::SafeLabel::from_static(outcome))
                .count("stage", u64::from(diagnostic_stage.load(std::sync::atomic::Ordering::Acquire)))
                .count("elapsed_ms", u64::try_from(diagnostic_started.elapsed().as_millis()).unwrap_or(u64::MAX))
                .emit();
        };
        type_dispatched_checkpoint(pid, checkpoint).inspect_err(|_| report("initial_checkpoint"))?;
        let deadline = Instant::now() + Duration::from_millis(1_300);
        let Some(permit) = super::SuccessorReadPermit::acquire() else {
            type_dispatched_checkpoint(pid, checkpoint).inspect_err(|_| report("permit_checkpoint"))?;
            report("no_permit");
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
            diagnostic_stage: diagnostic_stage.clone(),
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
            type_dispatched_checkpoint(pid, checkpoint).inspect_err(|_| report("spawn_checkpoint"))?;
            report("spawn_failed");
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        loop {
            type_dispatched_checkpoint(pid, checkpoint).inspect_err(|_| report("waiting_checkpoint"))?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                report("deadline");
                return Err(EngineError::TypeTextOutcomeUnknown);
            }
            match receiver.recv_timeout(remaining.min(Duration::from_millis(25))) {
                Ok(result) => {
                    type_dispatched_checkpoint(pid, checkpoint).inspect_err(|_| report("reply_checkpoint"))?;
                    if Instant::now() >= deadline {
                        report("late_reply");
                        return Err(EngineError::TypeTextOutcomeUnknown);
                    }
                    report(if result.is_ok() { "validated" } else { "worker_refused" });
                    return result.map(|target| target.0);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    type_dispatched_checkpoint(pid, checkpoint).inspect_err(|_| report("channel_checkpoint"))?;
                    report("channel_closed");
                    return Err(EngineError::TypeTextOutcomeUnknown);
                }
            }
        }
    }

    fn type_post_consume_target_passive(input: &TypePostconsumeInput) -> Result<ValidatedTarget, EngineError> {
        let stage = |value| input.diagnostic_stage.store(value, std::sync::atomic::Ordering::Release);
        stage(1);
        let target = validated_typing_target(&input.state, &input.element_id, input.deadline)
            .map_err(|_| {
                stage(101);
                EngineError::TypeTextOutcomeUnknown
            })?;
        stage(2);
        stage(3);
        if input.window.is_some()
            && !matches!(type_key_secure(&target.element), TypeSecureStatus::NonSecure)
        {
            stage(103);
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        if Instant::now() >= input.deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        let pid = input.state.app.pid;
        stage(4);
        let identity_matches = target.observed.focused == Some(true)
            && match input.focus_policy {
                TypeFocusPolicy::AppFocusedElement => type_focus_matches(&target.element, pid).is_ok(),
                TypeFocusPolicy::ObservedDescendant => type_key_focus_matches(&target.element, pid).is_ok(),
            };
        if !identity_matches || Instant::now() >= input.deadline {
            if !identity_matches { stage(104); }
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        stage(5);
        let value_matches = input.before.as_deref().is_none_or(|before| {
            let current_value = type_read_value(&target.element);
            current_value.as_deref() == Some(before)
                && current_value.as_deref().map(type_value_fingerprint)
                    == target.observed.value_fingerprint
        });
        if Instant::now() >= input.deadline {
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        stage(6);
        let range_matches = input.range.is_none_or(|range| type_read_range(&target.element) == Some(range));
        stage(7);
        let window_matches = input.window.as_ref().is_none_or(|expected| {
            type_window_of(&target.element).is_some_and(|current| {
                (unsafe { CFEqual(current.as_CFTypeRef(), expected.0.as_CFTypeRef()) }) != 0
            })
        });
        stage(8);
        let foreground_matches = !input.foreground || input.window.as_ref().is_some_and(|window| {
            type_foreground_window_matches(pid, &window.0)
                && type_focus_for_policy(&target.element, pid, input.focus_policy).is_ok()
        });
        let unchanged = value_matches && range_matches && window_matches && foreground_matches;
        if !unchanged || Instant::now() >= input.deadline {
            if !value_matches { stage(105); }
            else if !range_matches { stage(106); }
            else if !window_matches { stage(107); }
            else if !foreground_matches { stage(108); }
            return Err(EngineError::TypeTextOutcomeUnknown);
        }
        stage(9);
        Ok(target)
    }
