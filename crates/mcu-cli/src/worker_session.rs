//! One canonical lease per real CLI tool worker. The engine authenticates its owner from the
//! Unix socket's kernel peer identity; neither registration nor cleanup supplies a PID.
use crate::{Failure, Result};
use mcu_engine::{
    EngineRequest, EngineResponse, EngineService, EngineSocketClient, RequestControl,
};
use mcu_protocol::TraceContext;
use std::{io::Write, time::Duration};

const ENROLLMENT_BUDGET: Duration = Duration::from_secs(5);
const CLEANUP_BUDGET: Duration = Duration::from_secs(2);

pub(super) struct SessionLease {
    client: EngineSocketClient,
    id: String,
}

impl SessionLease {
    pub(super) fn enroll(client: EngineSocketClient) -> Result<Self> {
        // Construct before the request: a failed/lost/mismatched ACK still runs the same
        // authenticated rollback on Drop, without replacing the original enrollment failure.
        let lease = Self {
            client,
            id: format!("cli-{}", uuid::Uuid::new_v4()),
        };
        let reply = lease
            .client
            .with_request_timeout(ENROLLMENT_BUDGET)
            .handle_controlled(
                EngineRequest::SessionConnected,
                TraceContext::root().with_benchmark_env(),
                RequestControl::with_timeout_for_session(ENROLLMENT_BUDGET, lease.id.clone()),
            )
            .map_err(|error| {
                let mut failure = Failure::new(
                    error.code(),
                    format!(
                        "CLI session enrollment failed: {error}. No tool request was dispatched."
                    ),
                    1,
                );
                failure.details = error.details().cloned().map(Box::new);
                failure
            })?;
        if !matches!(reply, EngineResponse::SessionConnected) {
            return Err(Failure::new(
                "worker_protocol_error",
                "CLI session enrollment returned a mismatched acknowledgement; no tool request was dispatched",
                1,
            ));
        }
        Ok(lease)
    }

    pub(super) fn id(&self) -> &str {
        &self.id
    }

    fn request_disconnect(&self) -> Result<()> {
        // A fresh control survives expiration/cancellation of the preceding tool call. The
        // engine owns the closing lease until actual controls/jobs/restoration settle; an ACK
        // acknowledges that cleanup request, not proof that asynchronous cleanup has finished.
        let response = self
            .client
            .with_request_timeout(CLEANUP_BUDGET)
            .handle_controlled(
                EngineRequest::SessionDisconnected,
                TraceContext::root().with_benchmark_env(),
                RequestControl::with_timeout_for_session(CLEANUP_BUDGET, self.id.clone()),
            )
            .map_err(|error| Failure::new(error.code(), error.to_string(), 1))?;
        if !matches!(response, EngineResponse::SessionDisconnected) {
            return Err(Failure::new(
                "worker_protocol_error",
                "CLI session cleanup returned a mismatched acknowledgement",
                1,
            ));
        }
        Ok(())
    }
}

impl Drop for SessionLease {
    fn drop(&mut self) {
        // Stay on this process: a detached helper cannot inherit its authenticated peer lease.
        // If transport failure prevents acknowledgement, app-owned peer-exit recovery remains
        // responsible for this existing lease. Report uncertainty instead of inventing success.
        if let Err(error) = self.request_disconnect() {
            let _ = writeln!(
                std::io::stderr().lock(),
                "mcu: canonical session cleanup acknowledgement unavailable ({}); do not assume cleanup finished",
                error.code
            );
        }
    }
}
