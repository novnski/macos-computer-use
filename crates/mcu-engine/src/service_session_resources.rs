use crate::session_leases::error;
use crate::session_resource_state::{ResourceReservation, scope_absent, validate_private_scope};
use crate::{
    EngineError, LocalEngine, RequestControl, SessionResourceKind, SessionResourceRequest,
    SessionResourceStatus,
};

impl LocalEngine {
    pub(crate) fn handle_session_resource(
        &self,
        request: SessionResourceRequest,
        control: &RequestControl,
    ) -> Result<SessionResourceStatus, EngineError> {
        let owner = control.owner_identity()?;
        let instance = crate::lifecycle::instance_id();
        let result = match request {
            SessionResourceRequest::Reserve {
                resource_id,
                kind,
                profile_path,
                upload_root,
            } => {
                if (kind == SessionResourceKind::IsolatedBrowser) != profile_path.is_some() {
                    return Err(error(
                        "session_resource_scope",
                        "Only isolated browser resources reserve an isolated profile",
                    ));
                }
                if let Some(path) = &profile_path {
                    validate_private_scope(path)?;
                }
                if let Some(path) = &upload_root {
                    validate_private_scope(path)?;
                }
                self.capture_admission.with_sessions(|state| {
                    self.operator.require_allowed(control.session_id(), None)?;
                    if state.engine_socket.is_none() {
                        return Err(error(
                            "session_resource_supervisor_unavailable",
                            "External resources require an app-owned engine socket supervisor",
                        ));
                    }
                    state.reserve_resource(
                        control.session_id(),
                        &owner,
                        ResourceReservation {
                            id: resource_id,
                            kind,
                            profile: profile_path,
                            uploads: upload_root,
                        },
                        instance,
                    )
                })
            }
            SessionResourceRequest::Adopt {
                parent_session_id,
                resource_id,
                lease_token,
            } => self.with_watched_session_owner(&owner, |state| {
                state.adopt_resource(
                    &parent_session_id,
                    resource_id,
                    lease_token,
                    &owner,
                    instance,
                )
            }),
            SessionResourceRequest::Close {
                resource_id,
                lease_token,
            } => {
                let status = self.capture_admission.with_sessions(|state| {
                    state.close_resource(
                        control.session_id(),
                        resource_id,
                        lease_token,
                        &owner,
                        instance,
                    )
                })?;
                self.session_cleanup_changed(control.session_id());
                Ok(status)
            }
            SessionResourceRequest::CleanupAck {
                parent_session_id,
                resource_id,
                lease_token,
            } => {
                let released = self.capture_admission.with_sessions(|state| {
                    state
                        .released_resources
                        .get(&(parent_session_id.clone(), resource_id, lease_token))
                        .filter(|(guardian, _)| *guardian == owner)
                        .map(|(_, status)| status.clone())
                });
                if let Some(released) = released {
                    return Ok(released);
                }
                let (profile, uploads) = self.capture_admission.with_sessions(|state| {
                    state.ack_scope(&parent_session_id, resource_id, lease_token, &owner)
                })?;
                // This independent readback supplements the guardian's actual cleanup
                // acknowledgment. A symlink, inaccessible path or surviving directory
                // never substitutes for confirmed absence.
                if profile.as_deref().is_some_and(|path| !scope_absent(path))
                    || uploads.as_deref().is_some_and(|path| !scope_absent(path))
                {
                    return Err(error(
                        "session_resource_cleanup_pending",
                        "Registered browser/profile/upload ownership still exists",
                    ));
                }
                let status = self.capture_admission.with_sessions(|state| {
                    state.ack_resource(
                        &parent_session_id,
                        resource_id,
                        lease_token,
                        &owner,
                        instance,
                    )
                })?;
                self.session_cleanup_changed(&parent_session_id);
                self.cancel_unused_owner_watches();
                Ok(status)
            }
            SessionResourceRequest::CleanupFailed {
                parent_session_id,
                resource_id,
                lease_token,
                code,
            } => {
                if code.is_empty()
                    || code.len() > 96
                    || !code.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'
                    })
                {
                    return Err(error(
                        "invalid_input",
                        "Cleanup failure requires a bounded non-content error code",
                    ));
                }
                let status = self.capture_admission.with_sessions(|state| {
                    state.failed_resource(
                        &parent_session_id,
                        resource_id,
                        lease_token,
                        &owner,
                        instance,
                    )
                })?;
                self.session_cleanup_changed(&parent_session_id);
                Ok(status)
            }
        };
        self.refresh_presentation();
        result
    }
}
