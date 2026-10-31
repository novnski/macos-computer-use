impl LocalEngine {
    pub(crate) fn compatibility_action(
        &self,
        options: CompatibilityActionOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        use CompatibilityOperation as Op;
        let mut stored = self.observation_store().get(&options.observation_id)?;
        self.require_operator(control, &stored.app)?;
        control.check_before_dispatch()?;
        self.interventions.validate(&stored.intervention)?;
        let pointer = matches!(
            options.operation,
            Op::Click { .. } | Op::Hover { .. } | Op::Scroll { .. }
        );
        let element_id = match options.target {
            InputTarget::Element { element_id } => {
                if !stored.elements.iter().any(|row| row.id == element_id) {
                    return Err(EngineError::ElementNotObserved);
                }
                element_id
            }
            InputTarget::Focused => {
                let mut matches = stored
                    .elements
                    .iter()
                    .filter(|row| row.focused == Some(true));
                let row = matches.next().ok_or(EngineError::NoFocusedElement)?;
                if matches.next().is_some() {
                    return Err(EngineError::ElementIdentityUnavailable);
                }
                row.id.clone()
            }
            InputTarget::Point { x, y, window_id } => {
                if !pointer {
                    return Err(EngineError::InvalidInput(
                        "coordinates apply only to pointer operations".into(),
                    ));
                }
                if let Some((point, window)) =
                    self.resolve_capture_point(&options.observation_id, x, y, control)?
                {
                    if window_id.is_some_and(|id| id != window.window_id) {
                        return Err(EngineError::ElementChanged);
                    }
                    stored.coordinate_target =
                        Some(compatibility_input::CoordinateAuthority { point, window });
                    return self.compatibility_pointer_operation(
                        stored,
                        options.observation_id,
                        "capture_point".into(),
                        options.operation,
                        control,
                    );
                }
                if !x.is_finite() || !y.is_finite() {
                    return Err(EngineError::PointerOutsideWindow);
                }
                let mut windows = stored.windows.iter().filter(|window| {
                    window.on_screen
                        && window_id.is_none_or(|id| id == window.window_id)
                        && x >= window.bounds.x
                        && y >= window.bounds.y
                        && x < window.bounds.x + window.bounds.width
                        && y < window.bounds.y + window.bounds.height
                });
                let window = windows
                    .next()
                    .ok_or(EngineError::PointerOutsideWindow)?
                    .clone();
                if windows.next().is_some() {
                    return Err(EngineError::InvalidInput(
                        "point intersects multiple observed windows; pass windowId".into(),
                    ));
                }
                stored.coordinate_target = Some(compatibility_input::CoordinateAuthority {
                    point: [x, y],
                    window,
                });
                "coordinate".into()
            }
            InputTarget::Visual { visual_id } => {
                if !pointer {
                    return Err(EngineError::InvalidInput(
                        "visual targets apply only to pointer operations".into(),
                    ));
                }
                let (point, window) =
                    self.resolve_visual_target(&options.observation_id, &visual_id, control)?;
                if !stored.windows.iter().any(|row| row == &window) {
                    return Err(EngineError::ElementChanged);
                }
                stored.coordinate_target =
                    Some(compatibility_input::CoordinateAuthority { point, window });
                visual_id
            }
            InputTarget::CapturePoint { x, y } => {
                if !pointer {
                    return Err(EngineError::InvalidInput(
                        "capture coordinates apply only to pointer operations".into(),
                    ));
                }
                let (point, window) = self
                    .resolve_capture_point(&options.observation_id, x, y, control)?
                    .ok_or(EngineError::StaleObservation)?;
                if !stored.windows.iter().any(|row| row == &window) {
                    return Err(EngineError::ElementChanged);
                }
                stored.coordinate_target =
                    Some(compatibility_input::CoordinateAuthority { point, window });
                "capture_point".into()
            }
        };
        let observation_id = options.observation_id;
        self.compatibility_pointer_operation(
            stored,
            observation_id,
            element_id,
            options.operation,
            control,
        )
    }

    fn compatibility_pointer_operation(
        &self,
        mut stored: StoredObservation,
        observation_id: String,
        element_id: String,
        operation: CompatibilityOperation,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        use CompatibilityOperation as Op;
        match operation {
            Op::Click {
                button,
                count,
                duration_ms,
                delivery,
                pointer_route,
                key,
                background_modifier,
            } => {
                stored.click_key = key;
                stored.background_modifier = background_modifier;
                self.click_with_stored(
                    stored,
                    ClickOptions {
                        observation_id,
                        element_id,
                        button,
                        count,
                        duration_ms,
                        delivery,
                        pointer_route,
                    },
                    control,
                )
            }
            Op::Hover {
                duration_ms,
                delivery,
                pointer_route,
            } => self.move_pointer_with_stored(
                stored,
                MovePointerOptions {
                    observation_id,
                    element_id,
                    duration_ms,
                    delivery,
                    pointer_route,
                },
                control,
            ),
            Op::Scroll {
                direction,
                amount,
                delivery,
                pointer_route,
            } => self.scroll_with_stored(
                stored,
                ScrollOptions {
                    observation_id,
                    element_id,
                    direction,
                    amount,
                    delivery,
                    pointer_route,
                },
                control,
            ),
            Op::Key {
                key,
                duration_ms,
                delivery,
            } => {
                if !stored
                    .elements
                    .iter()
                    .any(|row| row.id == element_id && row.focused == Some(true))
                {
                    return Err(EngineError::NoFocusedElement);
                }
                self.observed_press_key(&observation_id, &key, duration_ms, delivery, control)
            }
            Op::TypeText {
                text,
                mode,
                overwrite,
                text_route,
                disable_substitutions,
                delivery,
            } => self.observed_type_text(
                &TypeTextOptions {
                    observation_id,
                    text,
                    mode,
                    overwrite,
                    text_route,
                    disable_substitutions,
                    delivery,
                    expected_element_id: Some(element_id),
                },
                control,
            ),
            Op::Paste {
                text,
                format,
                delivery,
            } => {
                if matches!(format, PasteFormat::Text) {
                    self.observed_type_text(
                        &TypeTextOptions {
                            observation_id,
                            text,
                            mode: TypeTextMode::Insert,
                            overwrite: false,
                            text_route: TextRoute::Auto,
                            disable_substitutions: false,
                            delivery,
                            expected_element_id: Some(element_id),
                        },
                        control,
                    )
                } else {
                    self.observed_rich_paste(
                        stored,
                        &observation_id,
                        &element_id,
                        &text,
                        format,
                        delivery,
                        control,
                    )
                }
            }
        }
    }
}
