#[tool_router(server_handler)]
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
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.migration_status"), trace);
        let result = MigrationStatus {
            runtime: "rust",
            phase: "native_read_path",
            production_ready: false,
            legacy_fallbacks: 0,
            telemetry_schema: 1,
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
        }): Parameters<RustObserveParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_observe"), trace.clone());
        let target = app_target(app);
        let result = self
            .cancellable_engine_typed(
                EngineRequest::Observe(ObserveOptions::bounded(
                    target,
                    limit.unwrap_or(100),
                    max_depth.unwrap_or(12),
                )),
                trace.child(),
                cancellation,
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
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&observation).expect("Rust observation is serializable"),
                )])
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
        let trace = TraceContext::root().with_benchmark_env();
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
                span.finish(Outcome::Success, None);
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

    /// Dispatch one background key or modifier chord to the still-focused safe control.
    #[tool(
        name = "mcu_rust_press_key",
        description = "Post one validated key or modifier chord to the app from a fresh Rust observation, optionally held for up to 10000 ms. The observed focused control must still be focused and non-secure. Held input is released on intervention or target exit. Background delivery only. Migration probe only."
    )]
    async fn rust_press_key(
        &self,
        Parameters(RustPressKeyParams {
            observation_id,
            key,
            duration_ms,
        }): Parameters<RustPressKeyParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self.telemetry.span(
            SafeLabel::from_static("mcp.rust_press_key"),
            trace.clone(),
        );
        let result = self
            .cancellable_engine_call(
                EngineRequest::PressKey(PressKeyOptions {
                    observation_id,
                    key,
                    duration_ms: duration_ms.unwrap_or(0),
                }),
                trace.child(),
                cancellation,
            )
            .await
            .and_then(|response| match response {
                EngineResponse::PressKey(result) => Ok(result),
                _ => Err(EngineError::Transport(
                    "press-key request returned a mismatched response".to_string(),
                )),
            });
        match result {
            Ok(result) => {
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("Rust key result is serializable"),
                )])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_press_key_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_press_key_failed: {error}"
                ))])
            }
        }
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
        let trace = TraceContext::root().with_benchmark_env();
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
        let trace = TraceContext::root().with_benchmark_env();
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
        let trace = TraceContext::root().with_benchmark_env();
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
        let trace = TraceContext::root().with_benchmark_env();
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
        description = "Capture one app's focused window as PNG through the Rust engine. Migration probe only; sends no input and shows no permission prompt."
    )]
    async fn rust_screenshot(
        &self,
        Parameters(RustScreenshotParams { app }): Parameters<RustScreenshotParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_screenshot"), trace.clone());
        let result = self
            .cancellable_engine_typed(
                EngineRequest::Capture(CaptureOptions {
                    target: app_target(app),
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::Capture(value) => Some(value),
                    _ => None,
                },
                "capture",
            )
            .await;
        match result {
            Ok(capture) => {
                let metadata = serde_json::json!({
                    "app": capture.app,
                    "windowId": capture.window_id,
                    "frame": capture.frame,
                    "pixelWidth": capture.pixel_width,
                    "pixelHeight": capture.pixel_height,
                    "pngBytes": capture.png.len(),
                    "elapsedMs": capture.elapsed_ms,
                });
                let png = STANDARD.encode(capture.png);
                span.finish(Outcome::Success, None);
                CallToolResult::success(vec![
                    ContentBlock::text(metadata.to_string()),
                    ContentBlock::image(png, "image/png"),
                ])
            }
            Err(error) => {
                span.finish(
                    error_outcome(&error),
                    Some(SafeLabel::from_static("rust_screenshot_failed")),
                );
                CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_screenshot_failed: {error}"
                ))])
            }
        }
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
