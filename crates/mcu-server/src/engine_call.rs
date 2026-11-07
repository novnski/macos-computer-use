use super::{cancellation_can_mutate, cancelled_local_engine_call, join_engine};
use mcu_engine::{
    EngineError, EngineRequest, EngineResponse, EngineService, EngineSocketClient, RequestControl,
};
use mcu_protocol::TraceContext;
use mcu_telemetry::Telemetry;
use std::{sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// One cancellation/dispatch boundary for direct MCP tools and embedded JavaScript bindings.
#[derive(Clone)]
pub(super) struct EngineCaller {
    pub engine: Arc<dyn EngineService>,
    pub remote_engine: Option<EngineSocketClient>,
    pub lifetime: CancellationToken,
    pub session_id: String,
    pub telemetry: Telemetry,
    pub client_label: Arc<std::sync::Mutex<Option<String>>>,
    pub fence: Arc<super::publication_fence::PublicationFence>,
}

impl EngineCaller {
    pub(super) async fn call(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        cancellation: CancellationToken,
        deadline: Option<std::time::Instant>,
        input_wait: Duration,
    ) -> Result<EngineResponse, EngineError> {
        self.admit_through_fence(&request, &trace, &cancellation, deadline)
            .await?;
        self.dispatch(request, trace, cancellation, deadline, input_wait)
            .await
    }

    pub(super) async fn dispatch(
        &self,
        request: EngineRequest,
        trace: TraceContext,
        cancellation: CancellationToken,
        deadline: Option<std::time::Instant>,
        input_wait: Duration,
    ) -> Result<EngineResponse, EngineError> {
        // Establish inline workflow budgets at admission, before Tokio can queue a blocking
        // task. Engine-local bounds only begin after that queue has already been drained.
        let wire = serde_json::to_value(&request).unwrap_or_default();
        let timeout_ms =
            mcu_engine::workflow_request_budget_ms(&request).or_else(|| match &request {
                EngineRequest::Wait(options) if (1..=30_000).contains(&options.timeout_ms) => {
                    Some(options.timeout_ms)
                }
                EngineRequest::Batch(options) | EngineRequest::Workflow(options)
                    if (1..=60_000).contains(&options.timeout_ms) =>
                {
                    Some(options.timeout_ms)
                }
                _ => match wire["method"].as_str() {
                    Some("compatibility_wait") => Some(
                        wire["timeoutMs"]
                            .as_u64()
                            .unwrap_or(10_000)
                            .min(120_000)
                            .saturating_add(5_000),
                    ),
                    Some("structured")
                        if ["script_run", "shortcut_run"]
                            .contains(&wire["action"].as_str().unwrap_or("")) =>
                    {
                        Some(
                            wire["args"]["timeoutMs"]
                                .as_u64()
                                .unwrap_or(if wire["action"] == "shortcut_run" {
                                    30_000
                                } else {
                                    10_000
                                })
                                .min(if wire["action"] == "shortcut_run" {
                                    300_000
                                } else {
                                    120_000
                                })
                                .saturating_add(5_000),
                        )
                    }
                    Some("action_contract") => {
                        let inner = &wire["request"];
                        let operation = inner.get("operation").unwrap_or(inner);
                        let duration = operation["durationMs"].as_u64().unwrap_or(0).min(120_000);
                        Some(65_000_u64.saturating_add(duration).saturating_add(
                            wire["options"]["leaseTimeoutMs"].as_u64().unwrap_or(0),
                        ))
                    }
                    _ => None,
                },
            });
        let remaining = deadline.map(|at| at.saturating_duration_since(std::time::Instant::now()));
        let budget = match (timeout_ms.map(Duration::from_millis), remaining) {
            (Some(requested), Some(remaining)) => Some(requested.min(remaining)),
            (requested, remaining) => requested.or(remaining),
        };
        let summary = wire
            .get("summary")
            .or_else(|| wire.get("options").and_then(|value| value.get("summary")))
            .or_else(|| wire.get("args").and_then(|value| value.get("summary")))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        let client = self.client_label.lock().expect("client label").clone();
        let mut control = budget
            .map_or_else(
                || RequestControl::for_session(self.session_id.clone()),
                |timeout| {
                    RequestControl::with_timeout_for_session(timeout, self.session_id.clone())
                },
            )
            .with_input_wait(input_wait)
            .with_activity(client.as_deref(), summary.as_deref())
            .with_client_name(client.as_deref());
        if matches!(&request, EngineRequest::NativeBatch(_))
            && let Some(slot) = super::REQUEST_BATCH_PROGRESS
                .try_with(Clone::clone)
                .ok()
                .flatten()
        {
            control = control.with_batch_progress(Arc::new(move |event| {
                if let Ok(mut latest) = slot.try_lock() {
                    *latest = Some((event, std::time::Instant::now()));
                }
            }));
        }
        let lifetime = self.lifetime.clone();
        if let Some(remote) = self.remote_engine.clone() {
            let id = Uuid::new_v4();
            let mutating = cancellation_can_mutate(&request);
            let claimed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let task_claimed = claimed.clone();
            let call_remote = budget.map_or_else(
                || remote.clone(),
                |budget| remote.with_request_timeout(budget.saturating_add(Duration::from_secs(2))),
            );
            let call_control = control.clone();
            let cancellation_trace = trace.clone();
            let mut task = tokio::task::spawn_blocking(move || {
                if task_claimed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    return Err(EngineError::CancelledBeforeDispatch);
                }
                call_remote.handle_with_id(id, request, trace, call_control)
            });
            let cancelled = async move {
                tokio::select! {
                    _ = cancellation.cancelled() => {},
                    _ = lifetime.cancelled() => {},
                }
            };
            tokio::select! {
                result = &mut task => join_engine(result),
                _ = cancelled => {
                    // A remote cancel can precede the queued local task's first connection.
                    // Retire both controls so that task cannot dispatch after cancellation.
                    control.cancel();
                    // A saturated host can reject the separate cancel connection. Preserve the
                    // original request's own terminal outcome. Watched calls also cancel through
                    // peer EOF without needing another host admission slot.
                    let _ = remote.cancel(id);
                    cancelled_local_engine_call(&mut task, &claimed, mutating, &self.telemetry, &cancellation_trace, "cancelled engine call did not return its terminal outcome").await
                }
            }
        } else {
            // Only a task that has not entered after cancellation is provably unable to dispatch.
            let mutating = cancellation_can_mutate(&request);
            let claimed = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let task_claimed = claimed.clone();
            let lifetime = self.lifetime.clone();
            let engine = self.engine.clone();
            let call_control = control.clone();
            let cancellation_trace = trace.clone();
            let mut task = tokio::task::spawn_blocking(move || {
                if task_claimed.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    return Err(EngineError::CancelledBeforeDispatch);
                }
                let public_observation_id = request.diagnostic_observation_id().map(str::to_owned);
                engine
                    .handle_controlled(request, trace, call_control.clone())
                    .map_err(|error| {
                        engine.decorate_public_error(
                            public_observation_id.as_deref(),
                            &call_control,
                            error,
                        )
                    })
            });
            let cancelled = async move {
                tokio::select! {
                    _ = cancellation.cancelled() => {},
                    _ = lifetime.cancelled() => {},
                }
            };
            tokio::select! {
                result = &mut task => join_engine(result),
                _ = cancelled => {
                    control.cancel();
                    cancelled_local_engine_call(&mut task, &claimed, mutating, &self.telemetry, &cancellation_trace, "cancelled local engine call did not return its terminal outcome").await
                }
            }
        }
    }
}
