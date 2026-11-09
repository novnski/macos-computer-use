//! Engine-owned artifact lifecycle. Native reads happen before taking store locks.
use crate::{
    CaptureArtifact, CaptureArtifactDiagnostic, CaptureArtifactOperation, CaptureArtifactResult,
    CaptureArtifactStore, EngineError, EngineResponse, LocalEngine, RequestControl,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

// Production remains disabled until the integrated VM acceptance is recorded.
pub(crate) const PRODUCTION_ENABLED: bool = false;

#[derive(Default)]
struct RuntimeState {
    store: Option<Arc<CaptureArtifactStore>>,
    sessions: HashSet<String>,
    digest: Option<String>,
    epoch: u64,
    policy_mutations: usize,
}
#[derive(Default)]
pub(crate) struct CaptureArtifactRuntime {
    state: Mutex<RuntimeState>,
    initialization: Mutex<()>,
    policy_gate: crate::capture_artifacts::gate::PublicationGate,
    capture_result_gate: crate::capture_artifacts::gate::PublicationGate,
}

pub(crate) struct CapturePolicyMutation(Arc<CaptureArtifactRuntime>);
impl Drop for CapturePolicyMutation {
    fn drop(&mut self) {
        let mut state = self
            .0
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.policy_mutations = state.policy_mutations.saturating_sub(1);
        state.epoch = state.epoch.saturating_add(1);
        state.digest = None;
        if let Some(store) = &state.store {
            store.update_privacy(format!("policy-write:{}", state.epoch));
        }
    }
}
impl CaptureArtifactRuntime {
    pub(crate) fn begin_policy_change(self: &Arc<Self>) -> CapturePolicyMutation {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.policy_mutations += 1;
        state.epoch = state.epoch.saturating_add(1);
        state.digest = None;
        if let Some(store) = &state.store {
            store.update_privacy(format!("policy-write:{}", state.epoch));
        }
        CapturePolicyMutation(self.clone())
    }
    pub(crate) fn register(&self, owner: &str) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.sessions.insert(owner.into());
        if let Some(store) = &state.store {
            store.register_session(owner);
        }
    }
    pub(crate) fn close(&self, owner: &str, exited: bool) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.sessions.remove(owner);
        if let Some(store) = &state.store {
            store.invalidate_session(owner, exited);
        }
    }
    pub(crate) fn reset(&self, owner: &str) {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(store) = &state.store {
            store.invalidate_session(owner, false);
            if state.sessions.contains(owner) {
                store.register_session(owner);
            }
        }
    }
    pub(crate) fn quiescent(&self, owner: &str) -> bool {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state
            .store
            .as_ref()
            .is_none_or(|store| store.session_reads(owner) == 0)
    }
    pub(crate) fn revoke(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.epoch = state.epoch.saturating_add(1);
        state.digest = None;
        if let Some(store) = &state.store {
            store.update_privacy(format!("revoked:{}", state.epoch));
        }
    }
    fn initialized_store(&self, instance: &str) -> Result<Arc<CaptureArtifactStore>, EngineError> {
        if let Some(store) = &self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .store
        {
            return Ok(store.clone());
        }
        // Only capture/read callers wait on initialization. Stop and privacy
        // invalidation use state and never acquire this filesystem-work mutex.
        let _initialization = self
            .initialization
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(store) = &self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .store
        {
            return Ok(store.clone());
        }
        let store = Arc::new(CaptureArtifactStore::for_instance(
            instance.into(),
            "uninitialized".into(),
        )?);
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for owner in &state.sessions {
            store.register_session(owner);
        }
        state.store = Some(store.clone());
        Ok(store)
    }
    pub(crate) fn snapshot(&self, instance: &str, owner: &str) -> Result<String, EngineError> {
        let before = {
            let state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.policy_mutations != 0 || state.epoch == u64::MAX {
                return Err(crate::perception::error(
                    "capture_policy_changed",
                    "capture policy is being changed",
                ));
            }
            state.epoch
        };
        #[cfg(target_os = "macos")]
        let policy = crate::native::operator_capture_privacy()?;
        #[cfg(not(target_os = "macos"))]
        let policy: Vec<crate::CapturePrivacySetting> =
            return Err(EngineError::UnsupportedPlatform);
        let encoded = serde_json::to_vec(&policy).map_err(|_| {
            crate::perception::error("capture_artifact_io", "capture policy serialization failed")
        })?;
        let digest = format!("{:x}", Sha256::digest(encoded));
        self.policy_gate.wait(owner)?;
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.epoch != before || state.policy_mutations != 0 {
            return Err(crate::perception::error(
                "capture_policy_changed",
                "capture policy changed during its read",
            ));
        }
        if state.digest.as_ref() != Some(&digest) {
            state.epoch = state.epoch.saturating_add(1);
            state.digest = Some(digest.clone());
        }
        let revision = format!("{instance}:{}:{digest}", state.epoch);
        // Store revision follows the epoch while the same short state lock is held.
        // update_privacy does not perform filesystem I/O.
        if let Some(store) = &state.store {
            store.update_privacy(revision.clone());
        }
        Ok(revision)
    }
    fn refresh(
        &self,
        instance: &str,
        owner: &str,
    ) -> Result<(Arc<CaptureArtifactStore>, String), EngineError> {
        let store = self.initialized_store(instance)?;
        let revision = self.snapshot(instance, owner)?;
        Ok((store, revision))
    }
}

impl LocalEngine {
    pub(crate) fn capture_artifact_enabled(&self) -> bool {
        PRODUCTION_ENABLED || self.health.capture_artifact_diagnostics_allowed()
    }
    pub(crate) fn artifact_owner(
        &self,
        control: &RequestControl,
        closing: bool,
    ) -> Result<(), EngineError> {
        let owner = control.owner_identity()?;
        self.capture_admission.with_sessions(|state| {
            let lease = state.sessions.get(control.session_id()).ok_or_else(|| {
                crate::perception::error(
                    "capture_artifact_unavailable",
                    "artifact session is not registered",
                )
            })?;
            if lease.owner != owner
                || (!closing && lease.phase != crate::session_leases::LeasePhase::Live)
            {
                return Err(crate::perception::error(
                    "capture_artifact_unavailable",
                    "artifact session is unavailable",
                ));
            }
            Ok(())
        })
    }
    pub(crate) fn artifact_app_allowed(
        &self,
        artifact: &CaptureArtifact,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        if artifact.source_bindings.is_empty() {
            let display = artifact.metadata.get("displayId").is_some()
                || artifact.metadata.get("display").is_some();
            if display
                && artifact.metadata["windows"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
            {
                return Ok(());
            }
            return Err(crate::perception::error(
                "capture_target_unavailable",
                "capture source birth is missing",
            ));
        }
        for source in &artifact.source_bindings {
            let app = source.current_app()?;
            self.require_operator(control, &app)?;
            #[cfg(target_os = "macos")]
            crate::native::recording_publication_allowed(&app, control)?;
        }
        Ok(())
    }
    pub(crate) fn handle_capture_artifact(
        &self,
        operation: CaptureArtifactOperation,
        control: &RequestControl,
    ) -> Result<CaptureArtifactResult, EngineError> {
        let closing = matches!(
            operation,
            CaptureArtifactOperation::Release { .. } | CaptureArtifactOperation::Discard { .. }
        );
        self.artifact_owner(control, closing)?;
        // Cleanup does not perform a new policy read and remains available after Stop.
        if let CaptureArtifactOperation::Discard {
            artifact_id,
            engine_instance_id,
        } = operation
        {
            let store = self
                .capture_artifacts
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .store
                .clone()
                .ok_or_else(|| {
                    crate::perception::error(
                        "capture_artifact_unavailable",
                        "capture artifact is unavailable",
                    )
                })?;
            store.discard_artifact(control.session_id(), &engine_instance_id, artifact_id)?;
            self.session_cleanup_changed(control.session_id());
            return Ok(CaptureArtifactResult::Discarded);
        }
        if let CaptureArtifactOperation::Release { token } = operation {
            if let Some(store) = &self
                .capture_artifacts
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .store
            {
                store.release(control.session_id(), token);
            }
            self.session_cleanup_changed(control.session_id());
            return Ok(CaptureArtifactResult::Released);
        }
        control.check_before_dispatch()?;
        let instance = self.worker_health().instance_id;
        let (store, revision) = self
            .capture_artifacts
            .refresh(&instance, control.session_id())?;
        control.check_before_dispatch()?;
        match operation {
            CaptureArtifactOperation::Acquire {
                artifact_id,
                engine_instance_id,
                lease_id,
            } => {
                let lease = store.acquire(
                    control.session_id(),
                    &engine_instance_id,
                    artifact_id,
                    &revision,
                    lease_id,
                )?;
                if let Err(error) = self
                    .artifact_app_allowed(&lease.artifact, control)
                    .and_then(|()| control.check_before_dispatch())
                {
                    store.release(control.session_id(), lease.token);
                    return Err(error);
                }
                Ok(CaptureArtifactResult::Lease {
                    lease: Box::new(lease),
                })
            }
            CaptureArtifactOperation::Validate { token } => {
                let artifact = store.lease_descriptor(control.session_id(), token)?;
                self.artifact_app_allowed(&artifact, control)?;
                control.check_before_dispatch()?;
                store.validate_lease(control.session_id(), token, &revision)?;
                Ok(CaptureArtifactResult::Validated)
            }
            CaptureArtifactOperation::Release { .. } | CaptureArtifactOperation::Discard { .. } => {
                unreachable!("release handled before policy reads")
            }
        }
    }

    pub(crate) fn prepare_capture_transport(
        &self,
        response: &mut EngineResponse,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        match self.detach_capture_artifact(response, control) {
            Ok(()) => Ok(()),
            Err(error) => {
                if let EngineResponse::Perception(result) = response {
                    let mut ids = vec![result.observation.observation_id.clone()];
                    if let Some(image) = &result.screenshot {
                        ids.push(image.capture_id.clone());
                    }
                    self.abandon_public_observations(&ids, control)?;
                }
                Err(error)
            }
        }
    }

    pub(crate) fn capture_artifact_diagnostic(
        &self,
        diagnostic: CaptureArtifactDiagnostic,
        control: &RequestControl,
    ) -> Result<crate::CaptureArtifactStatus, EngineError> {
        self.health.require_capture_artifact_diagnostic()?;
        self.artifact_owner(control, false)?;
        if let CaptureArtifactDiagnostic::SetExcluded { key, excluded } = &diagnostic {
            self.operator_set_capture_excluded(key, *excluded)?;
        }
        match &diagnostic {
            CaptureArtifactDiagnostic::HoldNextPolicyRead => self
                .capture_artifacts
                .policy_gate
                .hold(control.session_id()),
            CaptureArtifactDiagnostic::ReleasePolicyRead => self
                .capture_artifacts
                .policy_gate
                .release(control.session_id()),
            CaptureArtifactDiagnostic::HoldAfterCapture => self
                .capture_artifacts
                .capture_result_gate
                .hold(control.session_id()),
            CaptureArtifactDiagnostic::ReleaseAfterCapture => self
                .capture_artifacts
                .capture_result_gate
                .release(control.session_id()),
            CaptureArtifactDiagnostic::ProbePolicy => {
                self.capture_artifacts
                    .snapshot(&self.worker_health().instance_id, control.session_id())?;
            }
            _ => {}
        }
        let store = self
            .capture_artifacts
            .initialized_store(&self.worker_health().instance_id)?;
        match diagnostic {
            CaptureArtifactDiagnostic::Expire { artifact_id } => {
                store.diagnostic_expire(control.session_id(), artifact_id)
            }
            CaptureArtifactDiagnostic::FailNextPublish => {
                store.diagnostic_fail_next_publish(control.session_id())
            }
            CaptureArtifactDiagnostic::HoldNextPublish => {
                store.diagnostic_hold_next_publish(control.session_id())
            }
            CaptureArtifactDiagnostic::ReleasePublish => {
                store.diagnostic_release_publish(control.session_id())
            }
            CaptureArtifactDiagnostic::Status
            | CaptureArtifactDiagnostic::SetExcluded { .. }
            | CaptureArtifactDiagnostic::HoldNextPolicyRead
            | CaptureArtifactDiagnostic::ReleasePolicyRead
            | CaptureArtifactDiagnostic::ProbePolicy
            | CaptureArtifactDiagnostic::HoldAfterCapture
            | CaptureArtifactDiagnostic::ReleaseAfterCapture => {}
        }
        let mut status = store.status();
        status.policy_reader_held = self.capture_artifacts.policy_gate.waiting() != 0;
        status.capture_result_held = self.capture_artifacts.capture_result_gate.waiting() != 0;
        Ok(status)
    }
}

include!("capture_artifact_images.inc.rs");
