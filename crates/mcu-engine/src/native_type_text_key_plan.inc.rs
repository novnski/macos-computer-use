    #[derive(Clone, Copy)]
    enum TypeControlKey {
        Return,
        Tab,
    }

    struct TypeKeyChunk {
        units: Vec<u16>,
        source_units: usize,
    }

    struct TypeKeyRun {
        text: String,
        chunks: Vec<TypeKeyChunk>,
        source_units: usize,
    }

    enum TypeKeyStep {
        Run(TypeKeyRun),
        Control { key: TypeControlKey, source_units: usize },
    }

    struct TypeKeyPlan {
        steps: Vec<TypeKeyStep>,
        total_source_units: usize,
    }

    struct PreparedTypeEvent {
        down: CGEvent,
        up: CGEvent,
        source_units: usize,
    }

    struct PreparedTypeKeyRun {
        text: String,
        events: Vec<PreparedTypeEvent>,
        source_units: usize,
    }

    enum PreparedTypeKeyStep {
        Run(PreparedTypeKeyRun),
        Control { key: TypeControlKey, event: PreparedTypeEvent },
    }

    struct PreparedTypeKeyPlan {
        steps: Vec<PreparedTypeKeyStep>,
        total_source_units: usize,
    }

    fn type_prepare_key_plan(plan: TypeKeyPlan) -> Result<PreparedTypeKeyPlan, EngineError> {
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .map_err(|()| EngineError::EventCreation)?;
        let mut steps = Vec::with_capacity(plan.steps.len());
        for step in plan.steps {
            match step {
                TypeKeyStep::Run(run) => {
                    let mut events = Vec::with_capacity(run.chunks.len());
                    for chunk in run.chunks {
                        let event = type_prepare_event(&source, 0, Some(&chunk.units), chunk.source_units)?;
                        events.push(event);
                    }
                    steps.push(PreparedTypeKeyStep::Run(PreparedTypeKeyRun {
                        text: run.text,
                        events,
                        source_units: run.source_units,
                    }));
                }
                TypeKeyStep::Control { key, source_units } => {
                    let code = match key { TypeControlKey::Return => 36, TypeControlKey::Tab => 48 };
                    let event = type_prepare_event(&source, code, None, source_units)?;
                    steps.push(PreparedTypeKeyStep::Control { key, event });
                }
            }
        }
        Ok(PreparedTypeKeyPlan { steps, total_source_units: plan.total_source_units })
    }

    fn type_prepare_event(
        source: &CGEventSource,
        code: u16,
        unicode: Option<&[u16]>,
        source_units: usize,
    ) -> Result<PreparedTypeEvent, EngineError> {
        let down = CGEvent::new_keyboard_event(source.clone(), code, true)
            .map_err(|()| EngineError::EventCreation)?;
        let up = CGEvent::new_keyboard_event(source.clone(), code, false)
            .map_err(|()| EngineError::EventCreation)?;
        if let Some(units) = unicode {
            // Planned UTF-16 chunks contain complete scalars and no more than 20 units.
            down.set_string_from_utf16_unchecked(units);
            up.set_string_from_utf16_unchecked(units);
        }
        down.set_flags(CGEventFlags::empty());
        up.set_flags(CGEventFlags::empty());
        Ok(PreparedTypeEvent { down, up, source_units })
    }

    fn type_key_plan(
        text: &str,
        route: TextDeliveryRoute,
        grid_cell: bool,
    ) -> Result<TypeKeyPlan, EngineError> {
        let mut normalized = Vec::new();
        let mut source = text.chars().peekable();
        while let Some(scalar) = source.next() {
            if scalar == '\r' {
                let source_units = if source.peek() == Some(&'\n') {
                    source.next();
                    2
                } else {
                    1
                };
                normalized.push(('\n', source_units));
            } else {
                normalized.push((scalar, scalar.len_utf16()));
            }
        }
        if matches!(route, TextDeliveryRoute::KeysFields)
            && !grid_cell
            && normalized
                .iter()
                .enumerate()
                .any(|(index, (scalar, _))| *scalar == '\n' && index + 1 < normalized.len())
        {
            return Err(EngineError::InvalidInput(
                "interior Return in a one-line non-grid field must be sent separately".to_string(),
            ));
        }

        let mut steps = Vec::new();
        let mut run = Vec::new();
        for (scalar, source_units) in normalized {
            let control = match route {
                TextDeliveryRoute::KeysFields if scalar == '\t' => Some(TypeControlKey::Tab),
                TextDeliveryRoute::KeysFields | TextDeliveryRoute::KeysLines if scalar == '\n' => {
                    Some(TypeControlKey::Return)
                }
                _ => None,
            };
            if let Some(key) = control {
                if !run.is_empty() {
                    steps.push(TypeKeyStep::Run(type_key_run(&run)));
                    run.clear();
                }
                steps.push(TypeKeyStep::Control { key, source_units });
            } else {
                run.push((scalar, source_units));
            }
        }
        if !run.is_empty() {
            steps.push(TypeKeyStep::Run(type_key_run(&run)));
        }
        Ok(TypeKeyPlan {
            steps,
            total_source_units: text.encode_utf16().count(),
        })
    }

    fn type_key_run(scalars: &[(char, usize)]) -> TypeKeyRun {
        let mut text = String::new();
        let mut chunks = Vec::new();
        let mut units = Vec::with_capacity(20);
        let mut source_units_in_chunk = 0;
        let mut source_units_in_run = 0;
        for &(scalar, source_units) in scalars {
            let mut encoded = [0u16; 2];
            let encoded = scalar.encode_utf16(&mut encoded);
            if units.len() + encoded.len() > 20 {
                chunks.push(TypeKeyChunk { units, source_units: source_units_in_chunk });
                units = Vec::with_capacity(20);
                source_units_in_chunk = 0;
            }
            units.extend_from_slice(encoded);
            source_units_in_chunk += source_units;
            source_units_in_run += source_units;
            text.push(scalar);
        }
        if !units.is_empty() {
            chunks.push(TypeKeyChunk { units, source_units: source_units_in_chunk });
        }
        TypeKeyRun { text, chunks, source_units: source_units_in_run }
    }
