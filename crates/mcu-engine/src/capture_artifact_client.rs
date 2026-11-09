//! Binary reads through the same engine/session binding as their capture request.
use crate::{
    CaptureArtifact, CaptureArtifactOperation, CaptureArtifactResult, EngineError, EngineRequest,
    EngineResponse, EngineService, RequestControl,
};
use mcu_protocol::TraceContext;
use std::time::Duration;

struct ReleaseGuard<'a, T: EngineService + ?Sized> {
    engine: &'a T,
    owner: String,
    token: uuid::Uuid,
    trace: TraceContext,
    armed: bool,
}
impl<T: EngineService + ?Sized> ReleaseGuard<'_, T> {
    fn release(&mut self) -> Result<(), EngineError> {
        if !self.armed {
            return Ok(());
        }
        // Mark before sending. An uncertain acknowledgment must never cause a replay.
        self.armed = false;
        let cleanup =
            RequestControl::with_timeout_for_session(Duration::from_secs(2), self.owner.clone());
        match operation(
            self.engine,
            CaptureArtifactOperation::Release { token: self.token },
            self.trace.child(),
            cleanup,
        )? {
            CaptureArtifactResult::Released => Ok(()),
            _ => Err(crate::perception::error(
                "invalid_image",
                "capture release returned no acknowledgment",
            )),
        }
    }
}
impl<T: EngineService + ?Sized> Drop for ReleaseGuard<'_, T> {
    fn drop(&mut self) {
        if self.armed {
            // Preserve an existing unwind even if a custom EngineService panics.
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.release()));
        }
    }
}

fn operation<T: EngineService + ?Sized>(
    engine: &T,
    request: CaptureArtifactOperation,
    trace: TraceContext,
    control: RequestControl,
) -> Result<CaptureArtifactResult, EngineError> {
    match engine.handle_controlled(EngineRequest::CaptureArtifact(request), trace, control)? {
        EngineResponse::CaptureArtifact(result) => Ok(result),
        _ => Err(crate::perception::error(
            "invalid_image",
            "mismatched capture artifact reply",
        )),
    }
}

fn with_lease<T: EngineService + ?Sized, R>(
    engine: &T,
    artifact: &CaptureArtifact,
    trace: TraceContext,
    control: RequestControl,
    consume: impl FnOnce(&crate::CaptureArtifactLease) -> Result<R, EngineError>,
) -> Result<R, EngineError> {
    let token = uuid::Uuid::new_v4();
    // The token is chosen before sending, so a lost acquire acknowledgment can
    // still be cleaned up without resending acquisition or guessing a lease.
    let mut guard = ReleaseGuard {
        engine,
        owner: control.session_id().into(),
        token,
        trace: trace.clone(),
        armed: true,
    };
    let lease = match operation(
        engine,
        CaptureArtifactOperation::Acquire {
            artifact_id: artifact.artifact_id,
            engine_instance_id: artifact.engine_instance_id.clone(),
            lease_id: token,
        },
        trace.child(),
        control.clone(),
    )? {
        CaptureArtifactResult::Lease { lease } => lease,
        _ => {
            return Err(crate::perception::error(
                "invalid_image",
                "capture acquire returned no lease",
            ));
        }
    };
    let result = (|| {
        if lease.token != token || lease.artifact != *artifact {
            return Err(crate::perception::error(
                "invalid_image",
                "capture descriptor changed",
            ));
        }
        let value = consume(&lease)?;
        match operation(
            engine,
            CaptureArtifactOperation::Validate { token: lease.token },
            trace.child(),
            control.clone(),
        )? {
            CaptureArtifactResult::Validated => Ok(value),
            _ => Err(crate::perception::error(
                "invalid_image",
                "capture validation returned no acknowledgment",
            )),
        }
    })();
    let released = guard.release();
    match (result, released) {
        (Err(error), _) => Err(error),
        (Ok(value), Ok(())) => Ok(value),
        (Ok(_), Err(error)) => Err(error),
    }
}

pub(crate) fn read<T: EngineService + ?Sized>(
    engine: &T,
    artifact: &CaptureArtifact,
    trace: TraceContext,
    control: RequestControl,
) -> Result<Vec<u8>, EngineError> {
    with_lease(
        engine,
        artifact,
        trace,
        control,
        crate::read_capture_artifact,
    )
}

pub(crate) fn validate<T: EngineService + ?Sized>(
    engine: &T,
    artifact: &CaptureArtifact,
    trace: TraceContext,
    control: RequestControl,
) -> Result<(), EngineError> {
    with_lease(engine, artifact, trace, control, |_| Ok(()))
}
