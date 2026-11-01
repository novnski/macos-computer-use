//! Resource transitions, protected by the canonical admission mutex.
use crate::session_leases::{LeasePhase, ResourceLease, SessionRegistry, error};
use crate::{
    EngineError, ProcessOwnerIdentity, SessionResourceKind, SessionResourcePhase,
    SessionResourceRecovery, SessionResourceStatus,
};
use std::path::{Path, PathBuf};
use uuid::Uuid;
pub(crate) struct ResourceReservation {
    pub id: Uuid,
    pub kind: SessionResourceKind,
    pub profile: Option<PathBuf>,
    pub uploads: Option<PathBuf>,
}

pub(crate) fn validate_private_scope(path: &Path) -> Result<(), EngineError> {
    use std::os::unix::fs::MetadataExt;
    if !path.is_absolute()
        || path.as_os_str().as_encoded_bytes().len() > 4096
        || path
            .file_name()
            .and_then(|name| name.to_str())
            .is_none_or(|name| Uuid::parse_str(name).is_err())
    {
        return Err(error(
            "session_resource_scope",
            "A resource must reserve an absolute private UUID directory",
        ));
    }
    let parent = path
        .parent()
        .ok_or_else(|| error("session_resource_scope", "Resource directory has no parent"))?;
    let metadata = std::fs::symlink_metadata(parent).map_err(|_| {
        error(
            "session_resource_scope",
            "The private resource parent is unavailable",
        )
    })?;
    // SAFETY: read-only current uid query.
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o7777 != 0o700
        || parent.canonicalize().ok().as_deref() != Some(parent)
    {
        return Err(error(
            "session_resource_scope",
            "The resource parent must be a real owned private0700 directory",
        ));
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata)
            if !metadata.is_dir()
                || metadata.uid() != unsafe { libc::geteuid() }
                || metadata.mode() & 0o7777 != 0o700
                || path.canonicalize().ok().as_deref() != Some(path) =>
        {
            Err(error(
                "session_resource_scope",
                "The reserved resource directory is not a real owned private0700 directory",
            ))
        }
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(error(
            "session_resource_scope",
            "The reserved directory cannot be inspected",
        )),
        _ => Ok(()),
    }
}
pub(crate) fn scope_absent(path: &Path) -> bool {
    matches!(std::fs::symlink_metadata(path), Err(error) if error.kind() == std::io::ErrorKind::NotFound)
}
impl SessionRegistry {
    pub fn resource_status(
        &self,
        parent: &str,
        id: Uuid,
        instance: Uuid,
    ) -> Result<SessionResourceStatus, EngineError> {
        let lease = self.sessions.get(parent).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource parent session is unavailable",
            )
        })?;
        let resource = lease.resources.get(&id).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource reservation is unavailable",
            )
        })?;
        Ok(SessionResourceStatus {
            resource_id: id,
            lease_token: resource.token,
            parent_session_id: parent.to_owned(),
            owner: lease.owner.clone(),
            engine_instance_id: instance,
            phase: resource.phase,
            parent_closing: lease.phase != LeasePhase::Live,
            owner_exited: lease.owner_exited,
        })
    }
    pub fn reserve_resource(
        &mut self,
        parent: &str,
        owner: &ProcessOwnerIdentity,
        reservation: ResourceReservation,
        instance: Uuid,
    ) -> Result<SessionResourceStatus, EngineError> {
        let ResourceReservation {
            id,
            kind,
            profile,
            uploads,
        } = reservation;
        let lease = self.sessions.get_mut(parent).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "A live canonical session must register before resources",
            )
        })?;
        if lease.owner != *owner {
            return Err(error(
                "session_owner_mismatch",
                "Another kernel process owns the resource parent",
            ));
        }
        if lease.phase != LeasePhase::Live {
            return Err(error(
                "session_cleanup_pending",
                "The resource parent is closing",
            ));
        }
        if let Some(existing) = lease.resources.get(&id) {
            if existing.kind != kind
                || existing.profile_path != profile
                || existing.upload_root != uploads
            {
                return Err(error(
                    "session_resource_conflict",
                    "The resource identity already has another scope",
                ));
            }
            return self.resource_status(parent, id, instance);
        }
        if lease.resources.len() >= 64 {
            return Err(error(
                "session_resource_capacity",
                "The session has reached resource reservation capacity",
            ));
        }
        if self
            .released_resources
            .keys()
            .any(|(session, resource, _)| session == parent && *resource == id)
        {
            return Err(error(
                "session_resource_released",
                "Use a new resource UUID after confirmed cleanup",
            ));
        }
        lease.resources.insert(
            id,
            ResourceLease {
                token: Uuid::new_v4(),
                kind,
                profile_path: profile,
                upload_root: uploads,
                guardian: None,
                phase: SessionResourcePhase::Reserved,
                close_requested: false,
                recovery_started: false,
            },
        );
        self.resource_status(parent, id, instance)
    }
    pub fn adopt_resource(
        &mut self,
        parent: &str,
        id: Uuid,
        token: Uuid,
        guardian: &ProcessOwnerIdentity,
        instance: Uuid,
    ) -> Result<SessionResourceStatus, EngineError> {
        if let Some((_, released)) = self.released_resources.get(&(parent.to_owned(), id, token)) {
            return Ok(released.clone());
        }
        let lease = self.sessions.get_mut(parent).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource parent session is unavailable",
            )
        })?;
        if lease.owner == *guardian {
            return Err(error(
                "session_resource_guardian_required",
                "An independent guardian must acknowledge external resource cleanup",
            ));
        }
        let resource = lease.resources.get_mut(&id).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The provisional resource is unavailable",
            )
        })?;
        if resource.token != token {
            return Err(error(
                "session_resource_token_mismatch",
                "The resource generation does not match",
            ));
        }
        if resource.guardian.as_ref() == Some(guardian) {
            return self.resource_status(parent, id, instance);
        }
        if resource
            .guardian
            .as_ref()
            .is_some_and(|owner| owner != guardian)
        {
            return Err(error(
                "session_resource_guardian_busy",
                "Another live guardian owns this resource",
            ));
        }
        resource.guardian = Some(guardian.clone());
        resource.phase = if resource.close_requested {
            SessionResourcePhase::Closing
        } else {
            SessionResourcePhase::Adopted
        };
        self.resource_status(parent, id, instance)
    }
    pub fn close_resource(
        &mut self,
        parent: &str,
        id: Uuid,
        token: Uuid,
        owner: &ProcessOwnerIdentity,
        instance: Uuid,
    ) -> Result<SessionResourceStatus, EngineError> {
        if let Some((_, released)) = self.released_resources.get(&(parent.to_owned(), id, token)) {
            if released.owner != *owner {
                return Err(error(
                    "session_owner_mismatch",
                    "Another kernel process owns the released resource",
                ));
            }
            return Ok(released.clone());
        }
        let lease = self.sessions.get_mut(parent).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource parent session is unavailable",
            )
        })?;
        if lease.owner != *owner {
            return Err(error(
                "session_owner_mismatch",
                "Another kernel process owns the resource parent",
            ));
        }
        let resource = lease.resources.get_mut(&id).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource reservation is unavailable",
            )
        })?;
        if resource.token != token {
            return Err(error(
                "session_resource_token_mismatch",
                "The resource generation does not match",
            ));
        }
        resource.close_requested = true;
        if resource.phase != SessionResourcePhase::Unknown {
            resource.phase = SessionResourcePhase::Closing;
        }
        self.resource_status(parent, id, instance)
    }
    pub fn ack_scope(
        &self,
        parent: &str,
        id: Uuid,
        token: Uuid,
        guardian: &ProcessOwnerIdentity,
    ) -> Result<(Option<PathBuf>, Option<PathBuf>), EngineError> {
        let lease = self.sessions.get(parent).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource parent is unavailable",
            )
        })?;
        let resource = lease.resources.get(&id).ok_or_else(|| {
            error(
                "session_resource_unknown",
                "The resource reservation is unavailable",
            )
        })?;
        if resource.token != token || resource.guardian.as_ref() != Some(guardian) {
            return Err(error(
                "session_resource_guardian_mismatch",
                "Only the adopted kernel guardian may acknowledge this generation",
            ));
        }
        if !resource.close_requested {
            return Err(error(
                "session_resource_not_closing",
                "The live server has not retired this resource and its writers",
            ));
        }
        Ok((resource.profile_path.clone(), resource.upload_root.clone()))
    }
    pub fn ack_resource(
        &mut self,
        parent: &str,
        id: Uuid,
        token: Uuid,
        guardian: &ProcessOwnerIdentity,
        instance: Uuid,
    ) -> Result<SessionResourceStatus, EngineError> {
        if let Some((owner, released)) =
            self.released_resources.get(&(parent.to_owned(), id, token))
            && owner == guardian
        {
            return Ok(released.clone());
        }
        self.ack_scope(parent, id, token, guardian)?;
        let mut status = self.resource_status(parent, id, instance)?;
        status.phase = SessionResourcePhase::Released;
        self.sessions
            .get_mut(parent)
            .expect("validated session")
            .resources
            .remove(&id);
        if self.released_resources.len() >= 2048 {
            self.released_resources.clear();
        }
        self.released_resources.insert(
            (parent.to_owned(), id, token),
            (guardian.clone(), status.clone()),
        );
        Ok(status)
    }
    pub fn failed_resource(
        &mut self,
        parent: &str,
        id: Uuid,
        token: Uuid,
        guardian: &ProcessOwnerIdentity,
        instance: Uuid,
    ) -> Result<SessionResourceStatus, EngineError> {
        self.ack_scope(parent, id, token, guardian)?;
        self.sessions
            .get_mut(parent)
            .expect("validated session")
            .resources
            .get_mut(&id)
            .expect("validated resource")
            .phase = SessionResourcePhase::Unknown;
        self.resource_status(parent, id, instance)
    }
    pub fn recoverable_resources(
        &mut self,
        parent: &str,
        instance: Uuid,
    ) -> Vec<SessionResourceRecovery> {
        let available = 4_usize.saturating_sub(self.active_recoveries);
        if available == 0 {
            return Vec::new();
        }
        let Some(socket) = self.engine_socket.clone() else {
            return Vec::new();
        };
        let Some(lease) = self.sessions.get(parent) else {
            return Vec::new();
        };
        // A task guardian must quiesce the extension before isolated-profile recovery can
        // terminate Chrome. CleanupAck removes the task and wakes recovery admission again.
        let closing_browser_tasks = lease.resources.values().any(|resource| {
            resource.kind == SessionResourceKind::BrowserTask && resource.close_requested
        });
        let resources: Vec<_> = lease
            .resources
            .iter()
            .filter(|(_, resource)| {
                resource.close_requested
                    && resource.guardian.is_none()
                    && !resource.recovery_started
                    && !(closing_browser_tasks
                        && resource.kind == SessionResourceKind::IsolatedBrowser)
            })
            .map(|(id, _)| *id)
            .take(available)
            .collect();
        let mut output = Vec::new();
        for id in resources {
            let Ok(status) = self.resource_status(parent, id, instance) else {
                continue;
            };
            let lease = self.sessions.get_mut(parent).expect("validated session");
            lease.recovery_jobs += 1;
            let resource = lease.resources.get_mut(&id).expect("validated resource");
            resource.recovery_started = true;
            self.active_recoveries += 1;
            output.push(SessionResourceRecovery {
                engine_socket: socket.clone(),
                lease: status,
                kind: resource.kind,
                profile_path: resource.profile_path.clone(),
                upload_root: resource.upload_root.clone(),
            });
        }
        output
    }
}
