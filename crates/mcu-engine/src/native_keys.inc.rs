    pub(super) fn press_key_for_target(
        state: &StoredObservation,
        key: &str,
        duration_ms: u64,
        delivery: KeyDelivery,
        expected_element_id:Option<&str>,
        consume: impl FnOnce() -> Result<(), EngineError>,
        mut checkpoint: impl FnMut() -> Result<(), EngineError>,
    ) -> Result<ActionResult, EngineError> {
        if duration_ms > 120_000 {
            return Err(EngineError::InvalidInput(
                "durationMs exceeds 120000".to_string(),
            ));
        }
        let started = Instant::now();
        let chord = key_chord(key, duration_ms > 0)?;
        let focused = state
            .elements
            .iter()
            .find(|element| element.focused == Some(true) && expected_element_id.is_none_or(|id|element.id==id))
            .ok_or(EngineError::NoFocusedElement)?;
        let target = validated_target(state, &focused.id)?;
        if target.observed.focused != Some(true) {
            return Err(EngineError::ElementChanged);
        }
        if target.observed.secure {
            return Err(EngineError::SecureField);
        }
        let events = prepare_key_events(&chord)?;
        consume()?;
        checkpoint().map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
        type_focus_matches(&target.element,target.app.pid).map_err(|error| EngineError::PhysicalInputInterrupted(error.code().into()))?;
        let pid = target.app.pid;
        let target_was_background = !state.app.active;
        let front_before = super::focus::frontmost_pid();
        let mut release = KeyRelease::new(pid, delivery, events.up);
        for event in events.down {
            post_key_event(&event, pid, delivery);
        }
        let deadline = Instant::now() + Duration::from_millis(duration_ms);
        while Instant::now() < deadline {
            dispatched_key_checkpoint(pid, &mut checkpoint)?;
            std::thread::sleep(
                Duration::from_millis(10).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
        dispatched_key_checkpoint(pid, &mut checkpoint)?;
        release.release();
        let mut result = action_result(
            target.app,
            &focused.id,
            "CGEventKeyPress",
            started,
        );
        result.key_route = Some(KeyRouteResult {
            route: match delivery {
                KeyDelivery::Background => KeyRoute::BackgroundEvent,
                KeyDelivery::ForegroundLease => KeyRoute::ForegroundSession,
            },
            menu_path: None,
            target_was_background,
            frontmost_changed: front_before != super::focus::frontmost_pid(),
        });
        Ok(result)
    }

    struct KeyChord {
        modifiers: Vec<(u16, CGEventFlags)>,
        /// None only for a held modifier-only chord such as `shift` (legacy heldKey parity).
        code: Option<u16>,
    }

    struct PreparedKeyEvents {
        down: Vec<CGEvent>,
        up: Vec<CGEvent>,
    }

    struct KeyRelease {
        pid: i32,
        delivery: KeyDelivery,
        events: Option<Vec<CGEvent>>,
    }

    impl KeyRelease {
        fn new(pid: i32, delivery: KeyDelivery, events: Vec<CGEvent>) -> Self {
            Self {
                pid,
                delivery,
                events: Some(events),
            }
        }

        fn release(&mut self) {
            if let Some(events) = self.events.take() {
                for event in events {
                    post_key_event(&event, self.pid, self.delivery);
                }
            }
        }
    }

    fn post_key_event(event: &CGEvent, pid: i32, delivery: KeyDelivery) {
        match delivery {
            KeyDelivery::Background => event.post_to_pid(pid),
            KeyDelivery::ForegroundLease => event.post(CGEventTapLocation::Session),
        }
    }

    impl Drop for KeyRelease {
        fn drop(&mut self) {
            self.release();
        }
    }

    /// A tap needs a final non-modifier key. A hold (`durationMs > 0`) may also be modifiers
    /// only, which posts just their FlagsChanged down/up events, as the legacy worker's heldKey did.
    fn key_chord(key: &str, hold: bool) -> Result<KeyChord, EngineError> {
        let normalized = key.trim().to_ascii_lowercase();
        let parts = normalized.split('+').collect::<Vec<_>>();
        if normalized.len() > 128
            || parts.is_empty()
            || parts.len() > 5
            || parts.iter().any(|part| part.is_empty())
        {
            return Err(EngineError::UnsupportedKey(
                key.chars().take(64).collect(),
            ));
        }
        let last = parts[parts.len() - 1];
        let (code, modifier_parts) = match key_code(last) {
            Some(code) => (Some(code), &parts[..parts.len() - 1]),
            None if hold && modifier_key(last).is_some() => (None, &parts[..]),
            None => return Err(EngineError::UnsupportedKey(last.chars().take(64).collect())),
        };
        let mut modifiers = Vec::with_capacity(modifier_parts.len());
        let mut seen = HashSet::new();
        for part in modifier_parts {
            let modifier = modifier_key(part).ok_or_else(|| {
                EngineError::UnsupportedKey(part.chars().take(64).collect())
            })?;
            if !seen.insert(modifier.1.bits()) {
                return Err(EngineError::UnsupportedKey(
                    "duplicate modifier".to_string(),
                ));
            }
            modifiers.push(modifier);
        }
        Ok(KeyChord { modifiers, code })
    }

    fn modifier_key(key: &str) -> Option<(u16, CGEventFlags)> {
        Some(match key {
            "cmd" | "command" | "meta" | "super" => (55, CGEventFlags::CGEventFlagCommand),
            "shift" => (56, CGEventFlags::CGEventFlagShift),
            "alt" | "option" => (58, CGEventFlags::CGEventFlagAlternate),
            "ctrl" | "control" => (59, CGEventFlags::CGEventFlagControl),
            _ => return None,
        })
    }

    fn key_code(key: &str) -> Option<u16> {
        Some(match key {
            "a" => 0,
            "s" => 1,
            "d" => 2,
            "f" => 3,
            "h" => 4,
            "g" => 5,
            "z" => 6,
            "x" => 7,
            "c" => 8,
            "v" => 9,
            "b" => 11,
            "q" => 12,
            "w" => 13,
            "e" => 14,
            "r" => 15,
            "y" => 16,
            "t" => 17,
            "1" => 18,
            "2" => 19,
            "3" => 20,
            "4" => 21,
            "6" => 22,
            "5" => 23,
            "=" => 24,
            "9" => 25,
            "7" => 26,
            "-" => 27,
            "8" => 28,
            "0" => 29,
            "]" => 30,
            "o" => 31,
            "u" => 32,
            "[" => 33,
            "i" => 34,
            "p" => 35,
            "return" | "enter" => 36,
            "l" => 37,
            "j" => 38,
            "'" => 39,
            "k" => 40,
            ";" => 41,
            "\\" => 42,
            "," => 43,
            "/" => 44,
            "n" => 45,
            "m" => 46,
            "." => 47,
            "tab" => 48,
            "space" => 49,
            "`" => 50,
            "backspace" | "delete" => 51,
            "escape" | "esc" => 53,
            "home" => 115,
            "pageup" => 116,
            "forwarddelete" => 117,
            "end" => 119,
            "pagedown" => 121,
            "left" => 123,
            "right" => 124,
            "down" => 125,
            "up" => 126,
            _ => return None,
        })
    }

    fn prepare_key_events(chord: &KeyChord) -> Result<PreparedKeyEvents, EngineError> {
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let mut flags = CGEventFlags::empty();
        let mut down = Vec::with_capacity(chord.modifiers.len() + 1);
        for (code, flag) in &chord.modifiers {
            flags.insert(*flag);
            let event = CGEvent::new_keyboard_event(source.clone(), *code, true)
                .map_err(|()| EngineError::EventCreation)?;
            event.set_flags(flags);
            event.set_type(CGEventType::FlagsChanged);
            down.push(event);
        }
        let mut up = Vec::with_capacity(chord.modifiers.len() + 1);
        if let Some(code) = chord.code {
            let key_down = CGEvent::new_keyboard_event(source.clone(), code, true)
                .map_err(|()| EngineError::EventCreation)?;
            key_down.set_flags(flags);
            down.push(key_down);
            let key_up = CGEvent::new_keyboard_event(source.clone(), code, false)
                .map_err(|()| EngineError::EventCreation)?;
            key_up.set_flags(flags);
            up.push(key_up);
        }
        for (code, flag) in chord.modifiers.iter().rev() {
            flags.remove(*flag);
            let event = CGEvent::new_keyboard_event(source.clone(), *code, false)
                .map_err(|()| EngineError::EventCreation)?;
            event.set_flags(flags);
            event.set_type(CGEventType::FlagsChanged);
            up.push(event);
        }
        Ok(PreparedKeyEvents { down, up })
    }

    fn dispatched_key_checkpoint(
        pid: i32,
        checkpoint: &mut impl FnMut() -> Result<(), EngineError>,
    ) -> Result<(), EngineError> {
        if process_terminated(pid) {
            return Err(EngineError::AppTerminatedDuringInput);
        }
        match checkpoint() {
            Ok(()) => Ok(()),
            Err(
                EngineError::InterventionMonitorUnavailable
                | EngineError::UserInteractionActive(_)
                | EngineError::UserInterventionRequiresObservation,
            ) => Err(EngineError::InputInterrupted),
            Err(EngineError::ForegroundChanged) if process_terminated(pid) => {
                Err(EngineError::AppTerminatedDuringInput)
            }
            Err(error) => Err(error),
        }
    }
