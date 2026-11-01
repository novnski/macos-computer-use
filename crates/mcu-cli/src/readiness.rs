//! Ordinary CLI work requires the signed app's actual owner and completed operator presentation.
//! Lifecycle control remains available independently so an outdated owner can shut down safely.
use crate::{Failure, Result};
use mcu_engine::{
    EngineRequest, EngineService, EngineSocketClient, PrivateEngineConfiguration,
    PrivateEngineMode, RequestControl,
};
use mcu_protocol::TraceContext;
use serde_json::{Value, json};
use std::{
    path::Path,
    time::{Duration, Instant},
};

pub fn control(socket: &Path, wire: Value, timeout: Duration) -> Result<Value> {
    let request: EngineRequest = serde_json::from_value(wire).map_err(|_| {
        Failure::new(
            "lifecycle_unavailable",
            "Runtime does not implement the lifecycle readiness contract",
            2,
        )
    })?;
    let client = EngineSocketClient::with_limits(
        socket.to_path_buf(),
        timeout,
        mcu_engine::DEFAULT_ENGINE_FRAME_BYTES,
    );
    let response = client
        .handle_controlled(
            request,
            TraceContext::root().with_benchmark_env(),
            RequestControl::with_timeout_for_session(
                timeout,
                format!("cli-lifecycle-{}", uuid::Uuid::new_v4()),
            ),
        )
        .map_err(|error| Failure::new(error.code(), error.to_string(), 2))?;
    let response = serde_json::to_value(response)?;
    response.get("data").cloned().ok_or_else(|| {
        Failure::new(
            "worker_protocol_error",
            "Lifecycle response has no state",
            2,
        )
    })
}
pub fn wait(
    socket: &Path,
    expected_build: &str,
    private: Option<&PrivateEngineConfiguration>,
    timeout: Duration,
) -> Result<Value> {
    let diagnostic = private.is_some_and(|config| config.mode == PrivateEngineMode::EngineHost);
    let started = Instant::now();
    let mut last = "worker_unreachable".to_string();
    while started.elapsed() < timeout {
        let state = control(
            socket,
            json!({"method":"lifecycle","action":"status"}),
            Duration::from_millis(500),
        );
        match state {
            Ok(state) => {
                let build = state["buildId"].as_str().ok_or_else(|| {
                    Failure::new(
                        "worker_identity_unverified",
                        "Worker did not report its actual loaded-code identity",
                        2,
                    )
                })?;
                if build != expected_build {
                    return Err(Failure::new(
                        "worker_build_mismatch",
                        "Running worker does not match the signed app's executable. Stop the outdated worker when idle before retrying; no action was sent.",
                        2,
                    ));
                }
                if state["instanceId"]
                    .as_str()
                    .is_none_or(|value| uuid::Uuid::parse_str(value).is_err())
                    || !state["ready"].is_boolean()
                    || !state["presentationReady"].is_boolean()
                {
                    return Err(Failure::new(
                        "worker_readiness_unverified",
                        "Worker readiness or process identity is missing; no action was sent",
                        2,
                    ));
                }
                let mode = state["readinessMode"].as_str().ok_or_else(|| {
                    Failure::new(
                        "worker_readiness_unverified",
                        "Worker did not identify its presentation mode",
                        2,
                    )
                })?;
                let expected_mode = if diagnostic {
                    "engine_only"
                } else {
                    "operator_presentation"
                };
                if mode != expected_mode {
                    return Err(Failure::new(
                        "worker_mode_mismatch",
                        "Worker presentation mode does not match the explicitly selected runtime; no action was sent",
                        2,
                    ));
                }
                if state["stopping"] == true {
                    return Err(Failure::new(
                        "worker_stopping",
                        "Worker is stopping; no action was sent",
                        2,
                    ));
                }
                if state["ready"] == true {
                    if (!diagnostic && state["presentationReady"] == true)
                        || (diagnostic && state["presentationReady"] == false)
                    {
                        return Ok(state);
                    }
                    return Err(Failure::new(
                        "worker_readiness_unverified",
                        "Worker readiness contradicts its presentation evidence; no action was sent",
                        2,
                    ));
                }
                last = "engine_not_ready".into();
            }
            Err(error)
                if error.code == "engine_transport_failed" || error.code == "request_timeout" =>
            {
                last = error.code;
            }
            Err(error) => return Err(error),
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Err(Failure::new(
        "worker_not_ready",
        format!(
            "Worker did not become ready within the startup deadline ({last}); no action was sent"
        ),
        2,
    ))
}
