impl LocalEngine {
    pub(crate) fn compatibility_action(
        &self,
        options: CompatibilityActionOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        // Preserve owner isolation before remembering an app for an uncertain error.
        let capture_pid = if matches!(&options.target, InputTarget::Point { .. } | InputTarget::CapturePoint { .. }) {
            self.observation_store().get_for_pixel(&options.observation_id, control.session_id()).ok()
                .filter(|stored| stored.authority_kind == ObservationAuthorityKind::Capture)
                .map(|stored| stored.app.pid)
        } else { None };
        let result = self.compatibility_action_inner(options, control);
        if let Some(pid) = capture_pid
            && result.as_ref().is_err_and(|error| error.outcome() == mcu_protocol::Outcome::Unknown)
        {
            // An error already classified as outcome-unknown may follow dispatched input.
            self.structured.require_public_look_after(pid);
        }
        result
    }

    fn compatibility_action_inner(
        &self,
        mut options: CompatibilityActionOptions,
        control: &RequestControl,
    ) -> Result<ActionResult, EngineError> {
        use CompatibilityOperation as Op;
        let mut stored = if matches!(
            &options.target,
            InputTarget::Point { .. } | InputTarget::CapturePoint { .. }
        ) {
            self.observation_store().get_for_pixel(&options.observation_id, control.session_id())?
        } else {
            self.observation_store().get(&options.observation_id)?
        };
        if stored.authority_mode == ObservationAuthorityMode::RetainedElementsOnly
            && (matches!(&options.operation, CompatibilityOperation::Drag { .. })
                || !matches!(&options.target, InputTarget::Element { .. }))
        {
            stored.require_coordinate_authority()?;
        }
        // A pre-dispatch replace refusal may include a non-secure prior preview. Foreign
        // sessions must be rejected before focus resolution or any such preview is read.
        if matches!(&options.operation, Op::TypeText { .. })
            && stored.owner_session != control.session_id()
        {
            return Err(EngineError::StaleObservation);
        }
        self.require_operator(control, &stored.app)?;
        control.check_before_dispatch()?;
        self.interventions.validate(&stored.intervention)?;
        let pointer = matches!(
            options.operation,
            Op::Click { .. }
                | Op::Hover { .. }
                | Op::Scroll { .. }
                | Op::Drag { .. }
                | Op::ContextMenu { .. }
        );
        let require_visible = matches!(options.operation, Op::Hover { .. });
        if let Op::Drag { points, .. } = &mut options.operation
            && let Some(mapped) =
                self.resolve_capture_path(&options.observation_id, points, control)?
            {
                *points = mapped;
            }

        let element_id = match options.target {
            InputTarget::Element { element_id } => {
                if !stored.elements.iter().any(|row| row.id == element_id) {
                    return Err(EngineError::ElementNotObserved);
                }
                element_id
            }
            InputTarget::Focused => {
                stored.allow_unnamed_focused = true;
                let focused = if matches!(
                    options.operation,
                    Op::TypeText { .. } | Op::Paste { format: PasteFormat::Text, .. }
                ) {
                    native::focused_type_target_id(&stored, control)
                } else {
                    native::focused_target_id(&stored, control)
                };
                match focused {
                    Ok(id) => id,
                    Err(EngineError::NoFocusedElement)
                        if matches!(options.operation, Op::Key { .. }) =>
                    {
                        "focused-key".into()
                    }
                    Err(error) => return Err(error),
                }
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
                    stored.coordinate_target = Some(compatibility_input::CoordinateAuthority {
                        point,
                        window,
                        point_is_ax: true,
                        require_visible,
                    });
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
                let window = match native::coordinate_window_at_point(
                    &stored, x, y, window_id, require_visible,
                ) {
                    Ok(window) => window,
                    Err(EngineError::PointerOutsideWindow) => {
                        // This is a hint only. The refused input is never remapped or dispatched.
                        let hint = {
                            let state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                            state.retained.get(control.session_id()).and_then(|last| {
                                let capture = &last.capture;
                                let frame = capture.frame;
                                let width = f64::from(last.returned_width);
                                let height = f64::from(last.returned_height);
                                if last.created.elapsed() >= Duration::from_secs(120)
                                    || capture.app.pid != stored.app.pid
                                    || capture.app.bundle_id != stored.app.bundle_id
                                    || capture.app.name != stored.app.name
                                    || window_id.is_some_and(|id| id != capture.window_id)
                                    || !frame.x.is_finite() || !frame.y.is_finite()
                                    || !frame.width.is_finite() || frame.width <= 0.0
                                    || !frame.height.is_finite() || frame.height <= 0.0
                                    || width <= 0.0 || height <= 0.0
                                    || x < 0.0 || y < 0.0 || x >= width || y >= height
                                { return None; }
                                let screen_x = frame.x + x * frame.width / width;
                                let screen_y = frame.y + y * frame.height / height;
                                let matches = stored.windows.iter().any(|window| {
                                    window.window_id == capture.window_id
                                        && (window.bounds.x - frame.x).abs() < 2.0
                                        && (window.bounds.y - frame.y).abs() < 2.0
                                        && (window.bounds.width - frame.width).abs() < 2.0
                                        && (window.bounds.height - frame.height).abs() < 2.0
                                        && screen_x >= window.bounds.x && screen_y >= window.bounds.y
                                        && screen_x < window.bounds.x + window.bounds.width
                                        && screen_y < window.bounds.y + window.bounds.height
                                });
                                matches.then_some((last.returned_width, last.returned_height, screen_x, screen_y))
                            })
                        };
                        return Err(if let Some((width, height, screen_x, screen_y)) = hint {
                            EngineError::Remote {
                                code: "outside_app_window".into(),
                                message: format!("The point ({x}, {y}) is outside the observed app windows; nothing was sent. If they are pixels of the last screenshot of this app ({width}x{height}), they are the screen point ({screen_x:.0}, {screen_y:.0}). Observe again and use screen points, or the coordinate space of a fresh screenshot."),
                                outcome: Outcome::Refused,
                            }
                        } else if stored.windows.is_empty() {
                            // The Dock and similar system UI draw their items without a window.
                            let identity = stored.app.bundle_id.as_deref().unwrap_or(&stored.app.name);
                            EngineError::Remote {
                                code: "outside_app_window".into(),
                                message: format!("{} has no window to capture or click by coordinates. Nothing was sent. Use its elements from macos_observe {{app: \"{identity}\"}} instead (a Dock item: macos_click its element to open it, use macos_secondary_action in the full tool profile with the observationId, elementId and action \"AXShowMenu\" for its menu).", stored.app.name),
                                outcome: Outcome::Refused,
                            }
                        } else { EngineError::PointerOutsideWindow });
                    }
                    Err(error) => return Err(error),
                };
                stored.coordinate_target = Some(compatibility_input::CoordinateAuthority {
                    point: [x, y],
                    window,
                    point_is_ax: true,
                    require_visible,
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
                stored.coordinate_target = Some(compatibility_input::CoordinateAuthority {
                    point,
                    window,
                    point_is_ax: true,
                    require_visible,
                });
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
                stored.coordinate_target = Some(compatibility_input::CoordinateAuthority {
                    point,
                    window,
                    point_is_ax: true,
                    require_visible,
                });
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
                if count == 1
                    && duration_ms == 0
                    && key.is_none()
                    && !matches!(background_modifier, crate::BackgroundModifier::Command)
                    && matches!(button, PointerButton::Left)
                    && let Some(result) = self.compatibility_simple_click(
                        &stored,
                        &observation_id,
                        &element_id,
                        delivery,
                        pointer_route,
                        control,
                    )? {
                        return Ok(result);
                    }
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
            Op::Drag {
                points,
                delivery,
                pointer_route,
                background_modifier,
            } => {
                stored.background_modifier = background_modifier;
                self.drag_with_stored(
                    stored,
                    DragOptions {
                        observation_id,
                        points,
                        delivery,
                        pointer_route,
                    },
                    control,
                )
            }
            Op::ContextMenu {
                path,
                menu_method,
                delivery,
            } => self.context_menu_with_stored(
                stored,
                &observation_id,
                &element_id,
                path,
                menu_method,
                delivery,
                control,
            ),
            Op::Key {
                key,
                duration_ms,
                delivery,
            } => self.compatibility_press_key(
                stored,
                &observation_id,
                &element_id,
                &key,
                duration_ms,
                delivery,
                control,
            ),
            Op::TypeText {
                text,
                mode,
                overwrite,
                text_route,
                disable_substitutions,
                delivery,
            } => {
                let previous: Option<CompatibilityPreviousText> = if mode == TypeTextMode::Replace {
                    #[cfg(target_os = "macos")]
                    { Some(native::compatibility_previous_text(&stored, &element_id, control)?) }
                    #[cfg(not(target_os = "macos"))]
                    { None }
                } else { None };
                let result = self.type_text_with_stored(
                    stored,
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
                );
                match result {
                    Ok(mut action) => {
                        if let Some(replaced) = action.typing.as_mut().and_then(|typing| typing.replaced.as_mut()) {
                            replaced.compatibility = previous;
                        }
                        Ok(action)
                    }
                    Err(EngineError::WouldReplaceContent) if previous.is_some() => {
                        let mut details = serde_json::to_value(previous).map_err(|_| EngineError::ActionPreparation("replacement metadata unavailable".into()))?;
                        details["outcome"] = serde_json::json!("refused");
                        details["replay"] = serde_json::json!(false);
                        Err(EngineError::Structured {
                            code: "would_replace_content".into(),
                            message: "The field already contains text; nothing was typed. Observe before replacing it.".into(),
                            details,
                        })
                    }
                    Err(error) => Err(error),
                }
            },
            Op::Paste {
                text,
                format,
                delivery,
            } => {
                if matches!(format, PasteFormat::Text) {
                    self.type_text_with_stored(
                        stored,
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
