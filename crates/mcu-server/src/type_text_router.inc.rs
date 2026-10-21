#[tool_router(router = type_text_tool_router)]
impl MigrationServer {
    /// Type into the observed focused editable control with a guarded route and exact readback.
    #[tool(
        name = "mcu_rust_type_text",
        description = "Type non-empty text into the focused, revalidated observed editable target. Secure fields refuse; replace of non-empty text requires overwrite=true. Detected Chromium refuses background key text before dispatch (text_keys_require_foreground); use foreground=lease for keys, or auto/value for printable background text. Auto printable Chromium uses whole-value delivery; Accessibility and value routes remain background-only. No route uses the clipboard. Only typing.verified=true confirms exact readback; otherwise observe again and never replay. Returns a successor observation only when safe."
    )]
    async fn rust_type_text(
        &self,
        Parameters(RustTypeTextParams {
            observation_id,
            text,
            mode,
            overwrite,
            text_route,
            expected_element_id,
            foreground,
        }): Parameters<RustTypeTextParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = TraceContext::root().with_benchmark_env();
        let span = self
            .telemetry
            .span(SafeLabel::from_static("mcp.rust_type_text"), trace.clone());

        // Bound untrusted input before it enters engine transport or any error path.
        if observation_id.len() != 36
            || Uuid::parse_str(&observation_id)
                .ok()
                .is_none_or(|id| id.to_string() != observation_id)
        {
            span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("rust_type_text_invalid_input")),
            );
            return type_text_input_error("observation_id must be a canonical UUID");
        }
        // Empty, oversized and NUL-bearing payloads are malformed at the MCP boundary. Other
        // control characters reach the engine's static unsupported_text_character refusal so
        // the established D1 error taxonomy remains stable while D2 permits Tab/CR/LF.
        if text.is_empty()
            || text.encode_utf16().take(100_001).count() > 100_000
            || text.contains('\0')
        {
            span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("rust_type_text_invalid_input")),
            );
            return type_text_input_error(
                "text must be non-empty, NUL-free, and at most 100000 UTF-16 units",
            );
        }
        if expected_element_id.as_ref().is_some_and(|id| {
            id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        }) {
            span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("rust_type_text_invalid_input")),
            );
            return type_text_input_error(
                "expected_element_id must be a bounded observed identifier",
            );
        }
        if matches!(foreground.as_ref(), Some(RustForegroundRoute::Lease))
            && matches!(text_route.as_ref(), Some(RustTextRoute::Accessibility | RustTextRoute::Value))
        {
            span.finish(
                Outcome::Refused,
                Some(SafeLabel::from_static("rust_type_text_invalid_input")),
            );
            return type_text_input_error(
                "foreground=lease requires text_route=auto or keys",
            );
        }

        let result = self
            .cancellable_engine_typed(
                EngineRequest::TypeText(TypeTextOptions {
                    observation_id,
                    text,
                    mode: mode.unwrap_or(RustTypeTextMode::Insert).into(),
                    overwrite: overwrite.unwrap_or(false),
                    text_route: text_route.unwrap_or(RustTextRoute::Auto).into(),
                    expected_element_id,
                    delivery: match foreground {
                        Some(RustForegroundRoute::Lease) => KeyDelivery::ForegroundLease,
                        None => KeyDelivery::Background,
                    },
                }),
                trace.child(),
                cancellation,
                |response| match response {
                    EngineResponse::TypeText(value) => Some(value),
                    _ => None,
                },
                "type-text",
            )
            .await;
        match result {
            Ok(mut result) => {
                let verified = result.typing.as_ref().is_some_and(|typing| typing.verified);
                if !verified {
                    // A partial key sequence or an unanswered AX write cannot carry an
                    // observation that authorizes another write, even if a remote engine
                    // accidentally attached one. Progress counts remain diagnostic.
                    result.requires_observation = true;
                    result.observation_id = None;
                    result.expires_in_ms = None;
                    result.elements = None;
                    result.effect = None;
                }
                let structured =
                    serde_json::to_value(&result).expect("Rust type-text result is serializable");
                if !verified {
                    span.finish(
                        Outcome::Unknown,
                        Some(SafeLabel::from_static("rust_type_text_unverified")),
                    );
                } else {
                    span.finish(Outcome::Success, None);
                }
                let mut response =
                    CallToolResult::success(vec![ContentBlock::text(structured.to_string())]);
                response.structured_content = Some(structured);
                response
            }
            Err(error) => {
                // A broken transport or mismatched reply cannot prove whether the
                // engine dispatched text before the response was lost. This also
                // covers a failed cancel send after the original request flushed.
                let transport_uncertain = matches!(&error, EngineError::Transport(_));
                let outcome = if transport_uncertain {
                    Outcome::Unknown
                } else {
                    error_outcome(&error)
                };
                span.finish(
                    outcome,
                    Some(SafeLabel::from_static("rust_type_text_failed")),
                );
                let code = if transport_uncertain {
                    "type_text_outcome_unknown"
                } else {
                    type_text_safe_error_code(error.code())
                };
                let guidance = if outcome == Outcome::Unknown {
                    "; observe again before deciding what happened; do not replay"
                } else {
                    ""
                };
                let mut response = CallToolResult::error(vec![ContentBlock::text(format!(
                    "rust_type_text_failed: {code}{guidance}"
                ))]);
                response.structured_content = Some(serde_json::json!({
                    "ok": false,
                    "code": code,
                    "outcome": outcome,
                }));
                response
            }
        }
    }
}

fn type_text_input_error(reason: &'static str) -> CallToolResult {
    let mut response = CallToolResult::error(vec![ContentBlock::text(format!(
        "rust_type_text_failed: invalid_input: {reason}; nothing was sent"
    ))]);
    response.structured_content = Some(serde_json::json!({
        "ok": false,
        "code": "invalid_input",
        "outcome": Outcome::Refused,
    }));
    response
}

// Never copy an engine-provided code or message into text output: a remote error
// field is transport data and could otherwise echo submitted content.
fn type_text_safe_error_code(code: &str) -> &'static str {
    match code {
        "invalid_input" => "invalid_input",
        "stale_observation" => "stale_observation",
        "element_not_observed" => "element_not_observed",
        "element_changed" => "element_changed",
        "element_identity_unavailable" => "element_identity_unavailable",
        "element_disabled" => "element_disabled",
        "action_preparation_failed" => "action_preparation_failed",
        "secure_field" => "secure_field",
        "no_focused_element" => "no_focused_element",
        "unsupported_value_target" => "unsupported_value_target",
        "would_replace_content" => "would_replace_content",
        "replace_unsupported" => "replace_unsupported",
        "text_route_unavailable" => "text_route_unavailable",
        "text_keys_require_foreground" => "text_keys_require_foreground",
        "unsupported_text_character" => "unsupported_text_character",
        "unsupported_key" => "unsupported_key",
        "event_creation_failed" => "event_creation_failed",
        "focus_not_moved" => "focus_not_moved",
        "focus_unconfirmed" => "focus_unconfirmed",
        "insert_uncertain" => "insert_uncertain",
        "invalid_text_range" => "invalid_text_range",
        "application_not_found" => "application_not_found",
        "application_discovery_failed" => "application_discovery_failed",
        "accessibility_not_allowed" => "accessibility_not_allowed",
        "accessibility_read_failed" => "accessibility_read_failed",
        "accessibility_action_outcome_unknown" => "accessibility_action_outcome_unknown",
        "type_text_outcome_unknown" => "type_text_outcome_unknown",
        "app_terminated" => "app_terminated",
        "app_unresponsive" => "app_unresponsive",
        "physical_input_interrupted" => "physical_input_interrupted",
        "user_interaction_active" => "user_interaction_active",
        "user_intervention_requires_observation" => "user_intervention_requires_observation",
        "intervention_monitor_unavailable" => "intervention_monitor_unavailable",
        "successor_interrupted" => "successor_interrupted",
        "cancelled" => "cancelled",
        "cancelled_after_dispatch" => "cancelled_after_dispatch",
        "request_timeout" => "request_timeout",
        "foreground_blocked_by_policy" => "foreground_blocked_by_policy",
        "foreground_activation_failed" => "foreground_activation_failed",
        "foreground_changed" => "foreground_changed",
        "foreground_lease_interrupted" => "foreground_lease_interrupted",
        "operator_paused" => "operator_paused",
        "app_stopped_by_user" => "app_stopped_by_user",
        "consent_denied" => "consent_denied",
        "security_dialog_protected" => "security_dialog_protected",
        "worker_ui_protected" => "worker_ui_protected",
        _ => "type_text_failed",
    }
}
