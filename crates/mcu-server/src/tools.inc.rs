#[tool_router(router = main_tool_router)]
impl MigrationServer {
    /// Foundation-only MCP conformance probe. This tool is not part of the production catalog.
    #[tool(
        name = "mcu_migration_status",
        description = "Report the Rust migration probe state. Available only in explicit migration-probe mode."
    )]
    fn migration_status(
        &self,
        Parameters(MigrationStatusParams {}): Parameters<MigrationStatusParams>,
    ) -> String {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.migration_status"), trace);
        let result = MigrationStatus {
            runtime: "rust",
            phase: "native_read_path",
            production_ready: false,
            legacy_fallbacks: 0,
            telemetry_schema: mcu_telemetry::SCHEMA_VERSION,
        };
        span.finish(Outcome::Success, None);
        serde_json::to_string(&result).expect("migration status is serializable")
    }

    /// Bounded, passive Accessibility tree probe with scalar values and secure-field redaction.
    #[tool(
        name = "mcu_rust_observe",
        description = "Read a bounded Accessibility tree with scalar values and secure-field redaction through the Rust engine. Migration probe only; sends no input and shows no permission prompt."
    )]
    async fn rust_observe(
        &self,
        Parameters(RustObserveParams {
            app,
            limit,
            max_depth,
            format,
            filter,
            include_blockers,
        }): Parameters<RustObserveParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_observe"), trace.clone());
        let target = app_target(app);
        let result = self
            .cancellable_engine_typed(
                EngineRequest::Observe(
                    ObserveOptions::bounded(target, limit.unwrap_or(100), max_depth.unwrap_or(12))
                        .with_blockers(include_blockers),
                ),
                trace.child(),
                cancellation.clone(),
                |response| match response {
                    EngineResponse::Observe(value) => Some(value),
                    _ => None,
                },
                "observe",
            )
            .await;
        match result {
            Ok(observation) => {
                span.finish(Outcome::Success, None);
                self.published_probe_observation(
                    observation,
                    format,
                    filter,
                    include_blockers,
                    trace.child(),
                    cancellation,
                )
                .await
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_observe_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_observe_failed: {error}"
                ))])
            }
        }
    }

    /// Dispatch one guarded AXPress from a fresh Rust observation.
    #[tool(
        name = "mcu_rust_press",
        description = "Press one identified control after revalidating its Rust observation. The observation is consumed immediately before dispatch and can never be replayed. A successful paired read returns the next observationId, elements and effect; otherwise requiresObservation stays true. Migration probe only."
    )]
    async fn rust_press(
        &self,
        Parameters(RustPressParams {
            observation_id,
            element_id,
        }): Parameters<RustPressParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_press"), trace.clone());
        let result = self
            .cancellable_engine_typed(
                EngineRequest::Press(PressOptions {
                    observation_id,
                    element_id,
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::Press(value) => Some(value),
                    _ => None,
                },
                "press",
            )
            .await;
        match result {
            Ok(result) => {
                let unknown = result.late_action.is_some() || result.outcome.as_deref() == Some("unknown");
                span.finish(if unknown { Outcome::Unknown } else { Outcome::Success }, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust press result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = error_outcome(&error);
                span.finish(outcome, Some(SafeLabel::from_static("rust_press_failed")));
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_press_failed: {error}"
                ))])
            }
        }
    }

    /// Dispatch one observed physical key/chord, or press one matching app-menu shortcut.
    #[tool(
        name = "mcu_rust_press_key",
        description = "With observation_id, post one validated key or modifier chord to the still-focused non-secure control, optionally held for up to 10000 ms; foreground=lease explicitly authorizes, activates and restores through app-owned policy. With app instead, press only a matching enabled menu shortcut through Accessibility without key events; duration_ms and foreground are invalid. Pass exactly one authority field. Migration probe only."
    )]
    async fn rust_press_key(
        &self,
        Parameters(RustPressKeyParams {
            observation_id,
            app,
            key,
            duration_ms,
            foreground,
        }): Parameters<RustPressKeyParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.press_key_tool(
            observation_id,
            app,
            key,
            duration_ms,
            foreground,
            cancellation,
        )
        .await
    }

    /// Post one observed background click without moving the hardware pointer.
    #[tool(
        name = "mcu_rust_click",
        description = "Click the finite center of one revalidated observed element. Omit foreground for window-routed per-process input that never activates or moves the hardware pointer. foreground=lease authorizes a session event with the real cursor, then restores cursor and prior app/window/Space. Supports left/right/middle, count 1-3 and a hold up to 10000 ms. Diagnostic pointer_route must stay auto with foreground. Migration probe only."
    )]
    async fn rust_click(
        &self,
        Parameters(params): Parameters<RustClickParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.click_tool(
            ClickOptions {
                observation_id: params.observation_id,
                element_id: params.element_id,
                button: params.button.map(Into::into).unwrap_or(PointerButton::Left),
                count: params.count.unwrap_or(1),
                duration_ms: params.duration_ms.unwrap_or(0),
                pointer_route: params.pointer_route.map(Into::into).unwrap_or_default(),
                delivery: match params.foreground {
                    Some(RustForegroundRoute::Lease) => KeyDelivery::ForegroundLease,
                    None => KeyDelivery::Background,
                },
            },
            cancellation,
        )
        .await
    }

    /// Post one observed background pointer move without moving the hardware pointer.
    #[tool(
        name = "mcu_rust_move",
        description = "Move to the finite center of one revalidated observed element. Omit foreground for one window-routed per-process mouseMoved event that leaves focus/cursor unchanged. foreground=lease authorizes the real cursor and a session event for up to 10000 ms, then restores cursor and prior app/window/Space. Diagnostic pointer_route must stay auto with foreground. Migration probe only."
    )]
    async fn rust_move_pointer(
        &self,
        Parameters(params): Parameters<RustMovePointerParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.move_pointer_tool(
            MovePointerOptions {
                observation_id: params.observation_id,
                element_id: params.element_id,
                duration_ms: params.duration_ms.unwrap_or(0),
                pointer_route: params.pointer_route.map(Into::into).unwrap_or_default(),
                delivery: match params.foreground {
                    Some(RustForegroundRoute::Lease) => KeyDelivery::ForegroundLease,
                    None => KeyDelivery::Background,
                },
            },
            cancellation,
        )
        .await
    }

    /// Dispatch one allowlisted value adjustment from a fresh Rust observation.
    #[tool(
        name = "mcu_rust_ax_action",
        description = "Perform AXIncrement or AXDecrement on one revalidated observed control. Authority, successor observation and no-replay behavior match mcu_rust_press. Migration probe only."
    )]
    async fn rust_ax_action(
        &self,
        Parameters(RustAxActionParams {
            observation_id,
            element_id,
            action,
        }): Parameters<RustAxActionParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_ax_action"), trace.clone());
        let result = self
            .cancellable_engine_typed(
                EngineRequest::AxAction(AxActionOptions {
                    observation_id,
                    element_id,
                    action: action.into(),
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::AxAction(value) => Some(value),
                    _ => None,
                },
                "AX action",
            )
            .await;
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust AX action result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = error_outcome(&error);
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_ax_action_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_ax_action_failed: {error}"
                ))])
            }
        }
    }

    /// Set one observed non-secure text field or text area's Accessibility value.
    #[tool(
        name = "mcu_rust_set_value",
        description = "Replace one revalidated, non-secure AXTextField or AXTextArea value. Secure and unsupported controls refuse before consuming authority. The value is never logged. Migration probe only."
    )]
    async fn rust_set_value(
        &self,
        Parameters(RustSetValueParams {
            observation_id,
            element_id,
            text,
        }): Parameters<RustSetValueParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_set_value"), trace.clone());
        let result = self
            .cancellable_engine_typed(
                EngineRequest::SetValue(SetValueOptions {
                    observation_id,
                    element_id,
                    text,
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::SetValue(value) => Some(value),
                    _ => None,
                },
                "set-value",
            )
            .await;
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust set-value result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = error_outcome(&error);
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_set_value_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_set_value_failed: {error}"
                ))])
            }
        }
    }

    /// Select one exact unique substring or place the cursor around it.
    #[tool(
        name = "mcu_rust_select_text",
        description = "Select an exact unique substring in an observed non-secure text control, optionally disambiguated by adjacent prefix/suffix, or place the cursor before/after it. Uses UTF-16 AX ranges. Migration probe only."
    )]
    async fn rust_select_text(
        &self,
        Parameters(RustSelectTextParams {
            observation_id,
            element_id,
            text,
            prefix,
            suffix,
            selection,
        }): Parameters<RustSelectTextParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_select_text"),
            trace.clone(),
        );
        let result = self
            .cancellable_engine_typed(
                EngineRequest::SelectText(SelectTextOptions {
                    observation_id,
                    element_id,
                    text,
                    prefix,
                    suffix,
                    selection: selection.into(),
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::SelectText(value) => Some(value),
                    _ => None,
                },
                "select-text",
            )
            .await;
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result)
                        .expect("Rust select-text result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = error_outcome(&error);
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_select_text_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_select_text_failed: {error}"
                ))])
            }
        }
    }

    /// Insert text at the observed non-secure control's current selection.
    #[tool(
        name = "mcu_rust_insert_text",
        description = "Insert non-empty text at or replace the observed selection in a revalidated, non-secure AXTextField or AXTextArea. The text is never logged. Migration probe only."
    )]
    async fn rust_insert_text(
        &self,
        Parameters(RustInsertTextParams {
            observation_id,
            element_id,
            text,
        }): Parameters<RustInsertTextParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_insert_text"),
            trace.clone(),
        );
        let result = self
            .cancellable_engine_typed(
                EngineRequest::InsertText(InsertTextOptions {
                    observation_id,
                    element_id,
                    text,
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::InsertText(value) => Some(value),
                    _ => None,
                },
                "insert-text",
            )
            .await;
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result)
                        .expect("Rust insert-text result is serializable"),
                )])
            }
            Err(error) => {
                let outcome = error_outcome(&error);
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_insert_text_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_insert_text_failed: {error}"
                ))])
            }
        }
    }

    /// Read app-owned operator state for this server session.
    #[tool(
        name = "mcu_rust_operator_status",
        description = "Read app-owned Pause/Stop, per-target stopped-session and foreground-policy state for this server session. foreground_operation optionally requests read-only foreground authorization; it never activates or sends input. Only the user-facing app can change policy. Migration probe only."
    )]
    async fn rust_operator_status(
        &self,
        Parameters(RustOperatorStatusParams {
            target_key,
            foreground_operation,
        }): Parameters<RustOperatorStatusParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.operator_status_tool(target_key, foreground_operation, cancellation)
            .await
    }

    /// End this server's app-owned operator/session membership.
    #[tool(
        name = "mcu_rust_turn_ended",
        description = "End this server session's app-owned task membership and remove it from per-target Stop state. Does not change other sessions. Migration probe only."
    )]
    async fn rust_turn_ended(
        &self,
        Parameters(RustTurnEndedParams {}): Parameters<RustTurnEndedParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.turn_ended_tool(cancellation).await
    }

    /// Capture the target's focused window through the Rust native engine.
    #[tool(
        name = "mcu_rust_screenshot",
        description = "Capture one app's focused/main window, or its exact window_id, as a secure-field-redacted PNG using ScreenCaptureKit. macOS may show its first-capture confirmation; consent refusal returns no image. Use mcu_rust_display_screenshot for a display."
    )]
    async fn rust_screenshot(
        &self,
        Parameters(RustScreenshotParams { app, window_id }): Parameters<RustScreenshotParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.screenshot_tool(app, window_id, cancellation).await
    }
}
fn app_target(app: String) -> AppTarget {
    if app.eq_ignore_ascii_case("frontmost") {
        AppTarget::Frontmost
    } else if let Ok(pid) = app.parse::<i32>() {
        AppTarget::Pid { pid }
    } else {
        AppTarget::Query { query: app }
    }
}

fn error_outcome(error: &EngineError) -> Outcome {
    error.outcome()
}
