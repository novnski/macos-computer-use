//! Session-local input fence for authority whose revocation is not yet confirmed.
//!
//! Only a confirmed revoke clears the fence, never a later read, so an old read that finishes
//! late cannot reopen input. Revokes name exact IDs and are idempotent, so concurrent callers
//! converge and a newer look is unaffected. Reads and cleanup requests are never fenced.
use std::{collections::HashSet, sync::Mutex, time::Instant};

use mcu_engine::{EngineError, EngineRequest, EngineResponse};
use mcu_protocol::TraceContext;
use tokio_util::sync::CancellationToken;

use super::{cancellation_can_mutate, engine_call::EngineCaller};

const MAX_PENDING: usize = 256;
const REVOKE_BUDGET: std::time::Duration = std::time::Duration::from_secs(2);

#[derive(Default)]
struct Pending {
    observations: HashSet<String>,
    system: HashSet<String>,
    // A bound was exceeded. Stay closed until the session ends; never open on overflow.
    overflow: bool,
}

#[derive(Default)]
pub(super) struct PublicationFence {
    pending: Mutex<Pending>,
    retry: tokio::sync::Mutex<()>,
}

impl PublicationFence {
    fn enroll(&self, observations: &[String], system: &[String]) {
        let mut pending = self.pending.lock().expect("publication fence");
        pending.observations.extend(observations.iter().cloned());
        pending.system.extend(system.iter().cloned());
        if pending.observations.len() + pending.system.len() > MAX_PENDING {
            pending.overflow = true;
        }
    }

    fn is_clear(&self) -> bool {
        let pending = self.pending.lock().expect("publication fence");
        !pending.overflow && pending.observations.is_empty() && pending.system.is_empty()
    }

    fn snapshot(&self) -> (Vec<String>, Vec<String>) {
        let pending = self.pending.lock().expect("publication fence");
        (
            pending.observations.iter().cloned().collect(),
            pending.system.iter().cloned().collect(),
        )
    }

    fn confirm_observations(&self, ids: &[String]) {
        let mut pending = self.pending.lock().expect("publication fence");
        for id in ids {
            pending.observations.remove(id);
        }
    }

    fn confirm_system(&self, id: &str) {
        self.pending
            .lock()
            .expect("publication fence")
            .system
            .remove(id);
    }
}

fn is_fenced(request: &EngineRequest) -> bool {
    cancellation_can_mutate(request)
        && !matches!(
            request,
            EngineRequest::Perceive(_)
                | EngineRequest::PerceiveDisplay { .. }
                | EngineRequest::ObserveRefresh { .. }
                | EngineRequest::ObservationPublished { .. }
                | EngineRequest::ObservationAbandon { .. }
                | EngineRequest::SystemAuthorityRevoke { .. }
                | EngineRequest::SessionConnected
                | EngineRequest::SessionDisconnected
                | EngineRequest::SessionResource(_)
                | EngineRequest::Lifecycle(_)
        )
}

impl EngineCaller {
    /// Refuse fenced input until every pending revoke is confirmed. The retry happens here so
    /// that recovery needs no separate step from the caller.
    pub(super) async fn admit_through_fence(
        &self,
        request: &EngineRequest,
        trace: &TraceContext,
        cancellation: &CancellationToken,
        deadline: Option<Instant>,
    ) -> Result<(), EngineError> {
        if self.fence.is_clear() || !is_fenced(request) {
            return Ok(());
        }
        let limit = Instant::now() + REVOKE_BUDGET;
        let limit = deadline.map_or(limit, |deadline| deadline.min(limit));
        let clear = tokio::select! {
            clear = self.retry_revokes(trace, limit) => clear,
            _ = cancellation.cancelled() => return Err(EngineError::CancelledBeforeDispatch),
        };
        if clear {
            Ok(())
        } else {
            Err(EngineError::Remote {
                code: "observation_required".into(),
                message: "An earlier observation could not be retired, so this input was refused. Nothing was sent. Obtain a fresh observation and do not replay any action.".into(),
                outcome: mcu_protocol::Outcome::Refused,
            })
        }
    }

    /// Enroll before the first attempt, so input is fenced for the whole revoke. Uses its own
    /// control because the request that triggered this cleanup is usually already cancelled.
    pub(super) async fn revoke_authority(
        &self,
        observations: Vec<String>,
        system: Vec<String>,
        trace: TraceContext,
    ) -> bool {
        if observations.is_empty() && system.is_empty() {
            return true;
        }
        self.fence.enroll(&observations, &system);
        self.retry_revokes(&trace, Instant::now() + REVOKE_BUDGET)
            .await
    }

    async fn retry_revokes(&self, trace: &TraceContext, limit: Instant) -> bool {
        let Ok(_retry) = tokio::time::timeout_at(limit.into(), self.fence.retry.lock()).await
        else {
            return false;
        };
        let (observations, system) = self.fence.snapshot();
        if !observations.is_empty() {
            let request = EngineRequest::ObservationAbandon {
                observation_ids: observations.clone(),
            };
            if matches!(
                self.dispatch(
                    request,
                    trace.child(),
                    CancellationToken::new(),
                    Some(limit),
                    std::time::Duration::ZERO,
                )
                .await,
                Ok(EngineResponse::ObservationAbandoned)
            ) {
                self.fence.confirm_observations(&observations);
            }
        }
        for id in system {
            let request = EngineRequest::SystemAuthorityRevoke {
                observation_id: id.clone(),
            };
            if matches!(
                self.dispatch(
                    request,
                    trace.child(),
                    CancellationToken::new(),
                    Some(limit),
                    std::time::Duration::ZERO,
                )
                .await,
                Ok(EngineResponse::SystemAuthorityRevoked)
            ) {
                self.fence.confirm_system(&id);
            }
        }
        self.fence.is_clear()
    }
}
