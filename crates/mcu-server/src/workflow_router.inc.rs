#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case", tag = "kind", deny_unknown_fields)]
enum RustWaitCondition {
    #[serde(rename = "element_exists")]
    Exists { identifier: String },
    #[serde(rename = "element_absent")]
    Absent { identifier: String },
    #[serde(rename = "element_value")]
    Value { identifier: String, equals: String },
}

impl From<RustWaitCondition> for mcu_engine::WaitCondition {
    fn from(value: RustWaitCondition) -> Self {
        match value {
            RustWaitCondition::Exists { identifier } => Self::ElementExists { identifier },
            RustWaitCondition::Absent { identifier } => Self::ElementAbsent { identifier },
            RustWaitCondition::Value { identifier, equals } => {
                Self::ElementValue { identifier, equals }
            }
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustWaitParams {
    /// Exact app name, bundle identifier, decimal pid, or frontmost. Resolved once.
    app: String,
    condition: RustWaitCondition,
    /// Total wait budget, 1-30000 ms. Defaults to 5000.
    timeout_ms: Option<u64>,
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case", tag = "kind", deny_unknown_fields)]
enum RustSequenceStep {
    Press {
        identifier: String,
    },
    AxAction {
        identifier: String,
        action: RustSequenceAction,
    },
    SetValue {
        identifier: String,
        text: String,
    },
    Wait {
        condition: RustWaitCondition,
        timeout_ms: u64,
    },
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
enum RustSequenceAction {
    Press,
    Increment,
    Decrement,
}

impl From<RustSequenceStep> for mcu_engine::SequenceStep {
    fn from(value: RustSequenceStep) -> Self {
        match value {
            RustSequenceStep::Press { identifier } => Self::Press { identifier },
            RustSequenceStep::AxAction { identifier, action } => Self::AxAction {
                identifier,
                action: match action {
                    RustSequenceAction::Press => ObservedAction::Press,
                    RustSequenceAction::Increment => ObservedAction::Increment,
                    RustSequenceAction::Decrement => ObservedAction::Decrement,
                },
            },
            RustSequenceStep::SetValue { identifier, text } => Self::SetValue { identifier, text },
            RustSequenceStep::Wait {
                condition,
                timeout_ms,
            } => Self::Wait {
                condition: condition.into(),
                timeout_ms,
            },
        }
    }
}

#[derive(Debug, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
struct RustSequenceParams {
    /// One-use authority from a fresh observe or a successful action. Consumed for the run.
    observation_id: String,
    /// 1-32 native steps. Identifiers must match exactly one element in each fresh successor.
    steps: Vec<RustSequenceStep>,
    /// Optional review label, up to 80 bytes. No file is read or executed.
    name: Option<String>,
    /// Total budget including waits, 1-60000 ms. Defaults to 30000.
    timeout_ms: Option<u64>,
}

impl From<RustSequenceParams> for mcu_engine::SequenceOptions {
    fn from(value: RustSequenceParams) -> Self {
        Self {
            observation_id: value.observation_id,
            steps: value.steps.into_iter().map(Into::into).collect(),
            name: value.name,
            timeout_ms: value.timeout_ms.unwrap_or(30_000),
        }
    }
}

#[tool_router(router = workflow_tool_router)]
impl MigrationServer {
    #[tool(
        name = "mcu_rust_wait",
        description = "Wait for one exact AX identifier to exist, be absent, or have a non-secure scalar value. Passive bounded reads, cancellation and at most 30000 ms. Only a complete matching read returns new one-use observation authority. Migration probe only."
    )]
    async fn rust_wait(
        &self,
        Parameters(params): Parameters<RustWaitParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.sequence_request(
            EngineRequest::Wait(mcu_engine::WaitOptions {
                target: app_target(params.app),
                condition: params.condition.into(),
                timeout_ms: params.timeout_ms.unwrap_or(5_000),
            }),
            "mcp.rust_wait",
            cancellation,
        )
        .await
    }

    #[tool(
        name = "mcu_rust_batch",
        description = "Run 1-32 native AX press, increment/decrement, set_value or wait steps under one cross-process action lock. Each action consumes one observation and uses only its fresh successor. Exact unique AX identifiers; first refusal, uncertainty, interruption or timeout stops the batch. No replay. Migration probe only."
    )]
    async fn rust_batch(
        &self,
        Parameters(params): Parameters<RustSequenceParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.sequence_request(
            EngineRequest::Batch(params.into()),
            "mcp.rust_batch",
            cancellation,
        )
        .await
    }

    #[tool(
        name = "mcu_rust_workflow",
        description = "Execute a reviewed bounded native workflow supplied inline, using the same guarded steps as mcu_rust_batch. Returns a run id and per-step handoff at the first divergence; never resumes or replays. Recording, demonstration, self-healing, browser steps and file execution are unsupported. Migration probe only."
    )]
    async fn rust_workflow(
        &self,
        Parameters(params): Parameters<RustSequenceParams>,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        self.sequence_request(
            EngineRequest::Workflow(params.into()),
            "mcp.rust_workflow",
            cancellation,
        )
        .await
    }
}

impl MigrationServer {
    async fn sequence_request(
        &self,
        request: EngineRequest,
        operation: &'static str,
        cancellation: CancellationToken,
    ) -> CallToolResult {
        let trace = request_trace();
        let span = self
            .telemetry
            .span(SafeLabel::from_static(operation), trace.clone());
        let result = self
            .cancellable_engine_call(request, trace.child(), cancellation)
            .await;
        let (outcome, code) = match &result {
            Ok(EngineResponse::Wait(_)) => (Outcome::Success, None),
            Ok(EngineResponse::Batch(result) | EngineResponse::Workflow(result)) => (
                if matches!(result.status, mcu_engine::SequenceStatus::Uncertain) { Outcome::Unknown } else { Outcome::Success },
                None,
            ),
            Ok(_) => (
                Outcome::Error,
                Some(SafeLabel::from_static("workflow_response_mismatch")),
            ),
            Err(error) => (
                error_outcome(error),
                Some(SafeLabel::from_static("workflow_failed")),
            ),
        };
        span.finish(outcome, code);
        match result {
            Ok(EngineResponse::Wait(result)) => CallToolResult::success(vec![ContentBlock::text(
                serde_json::to_string(&result).expect("wait result serializes"),
            )]),
            Ok(EngineResponse::Batch(result) | EngineResponse::Workflow(result)) => {
                CallToolResult::success(vec![ContentBlock::text(
                    serde_json::to_string(&result).expect("sequence result serializes"),
                )])
            }
            Ok(_) => CallToolResult::error(vec![ContentBlock::text(
                "workflow_failed: mismatched engine response",
            )]),
            Err(error) => CallToolResult::error(vec![ContentBlock::text(format!(
                "workflow_failed: {error}"
            ))]),
        }
    }
}
