//! Canonical session ownership. Every method runs under CaptureAdmission's mutex.
use crate::{
    EngineError, ProcessOwnerIdentity, ProcessOwnerWatch, RequestControl, SessionResourceKind,
    SessionResourcePhase,
};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum LeasePhase {
    Live,
    Closing,
    Unknown,
}
pub(crate) struct ResourceLease {
    pub token: Uuid,
    pub kind: SessionResourceKind,
    pub profile_path: Option<PathBuf>,
    pub upload_root: Option<PathBuf>,
    pub guardian: Option<ProcessOwnerIdentity>,
    pub phase: SessionResourcePhase,
    pub close_requested: bool,
    pub recovery_started: bool,
}
pub(crate) struct SessionLease {
    pub owner: ProcessOwnerIdentity,
    pub generation: Uuid,
    pub phase: LeasePhase,
    pub owner_exited: bool,
    pub cleanup_started: bool,
    pub check_running: bool,
    pub check_again: bool,
    pub cleanup_failed: bool,
    pub desktop_done: bool,
    pub recovery_jobs: usize,
    pub resources: HashMap<Uuid, ResourceLease>,
}
#[derive(Default)]
pub(crate) struct SessionRegistry {
    pub sessions: HashMap<String, SessionLease>,
    pub watches: HashMap<ProcessOwnerIdentity, Arc<ProcessOwnerWatch>>,
    pub controls: HashMap<Uuid, RequestControl>,
    pub retired: HashSet<String>,
    pub engine_socket: Option<PathBuf>,
    pub active_recoveries: usize,
    pub released_resources:
        HashMap<(String, Uuid, Uuid), (ProcessOwnerIdentity, crate::SessionResourceStatus)>,
}
pub(crate) fn error(code: &str, message: &str) -> EngineError {
    crate::perception::error(code, message)
}
impl SessionRegistry {
    pub fn len(&self) -> usize {
        self.sessions.len()
    }
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }
    pub fn recovering(&self) -> usize {
        self.sessions
            .values()
            .filter(|lease| lease.phase != LeasePhase::Live)
            .count()
    }
    pub fn unknown(&self) -> usize {
        self.sessions
            .values()
            .filter(|lease| {
                lease.cleanup_failed
                    || lease.phase == LeasePhase::Unknown
                    || lease
                        .resources
                        .values()
                        .any(|resource| resource.phase == SessionResourcePhase::Unknown)
            })
            .count()
    }
    pub fn resources(&self) -> usize {
        self.sessions
            .values()
            .map(|lease| lease.resources.len())
            .sum()
    }
    pub fn admit_request(
        &mut self,
        control: &RequestControl,
        session_only: bool,
    ) -> Result<Uuid, EngineError> {
        if !session_only {
            if let Some(lease) = self.sessions.get(control.session_id()) {
                if lease.phase != LeasePhase::Live {
                    return Err(error(
                        "session_cleanup_pending",
                        "The session is closing; no new work was started",
                    ));
                }
                let caller = control.owner_identity()?;
                let delegated = lease.resources.values().any(|resource| {
                    resource.guardian.as_ref() == Some(&caller)
                        && !resource.close_requested
                        && resource.phase == SessionResourcePhase::Adopted
                });
                if lease.owner != caller && !delegated {
                    return Err(error(
                        "session_owner_mismatch",
                        "The kernel process is not this session's owner or adopted guardian",
                    ));
                }
            } else if self.retired.contains(control.session_id()) {
                return Err(error(
                    "session_cleanup_pending",
                    "The closed session must register a new owner before new work",
                ));
            }
        }
        let id = Uuid::new_v4();
        self.controls.insert(id, control.clone());
        Ok(id)
    }
    pub fn finish_request(&mut self, id: Uuid) -> Option<RequestControl> {
        self.controls.remove(&id)
    }
    pub fn register(
        &mut self,
        session: &str,
        owner: &ProcessOwnerIdentity,
    ) -> Result<Uuid, EngineError> {
        if session.is_empty()
            || session.len() > 128
            || !session.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b':')
            })
        {
            return Err(error(
                "invalid_input",
                "A connected session requires a bounded identifier",
            ));
        }
        if let Some(existing) = self.sessions.get(session) {
            if existing.owner != *owner {
                return Err(error(
                    "session_owner_mismatch",
                    "Another kernel process owns this session",
                ));
            }
            if existing.phase != LeasePhase::Live {
                return Err(error(
                    "session_cleanup_pending",
                    "Session cleanup has not been acknowledged",
                ));
            }
            return Ok(existing.generation);
        }
        if self.sessions.len() >= 1024 {
            return Err(error(
                "engine_session_capacity",
                "The engine has reached connected-session capacity",
            ));
        }
        let generation = Uuid::new_v4();
        self.retired.remove(session);
        self.sessions.insert(
            session.to_owned(),
            SessionLease {
                owner: owner.clone(),
                generation,
                phase: LeasePhase::Live,
                owner_exited: false,
                cleanup_started: false,
                check_running: false,
                check_again: false,
                cleanup_failed: false,
                desktop_done: false,
                recovery_jobs: 0,
                resources: HashMap::new(),
            },
        );
        Ok(generation)
    }
    pub fn close(
        &mut self,
        session: &str,
        owner: Option<&ProcessOwnerIdentity>,
        exited: bool,
    ) -> Result<Vec<RequestControl>, EngineError> {
        let Some(lease) = self.sessions.get_mut(session) else {
            return Ok(Vec::new());
        };
        if owner.is_some_and(|owner| *owner != lease.owner) {
            return Err(error(
                "session_owner_mismatch",
                "Another kernel process owns this session",
            ));
        }
        lease.phase = LeasePhase::Closing;
        lease.owner_exited |= exited;
        for resource in lease.resources.values_mut() {
            resource.close_requested = true;
            if resource.phase != SessionResourcePhase::Unknown {
                resource.phase = SessionResourcePhase::Closing;
            }
        }
        Ok(self
            .controls
            .values()
            .filter(|control| control.session_id() == session)
            .cloned()
            .collect())
    }
    pub fn owner_lost(
        &mut self,
        owner: &ProcessOwnerIdentity,
        verified_exit: bool,
    ) -> (Vec<String>, Vec<RequestControl>) {
        let sessions: Vec<_> = self
            .sessions
            .iter()
            .filter(|(_, lease)| lease.owner == *owner)
            .map(|(session, _)| session.clone())
            .collect();
        let mut changed = sessions.clone();
        let mut controls = Vec::new();
        for session in sessions {
            if let Ok(cancel) = self.close(&session, Some(owner), verified_exit) {
                controls.extend(cancel);
            }
            if !verified_exit {
                if let Some(lease) = self.sessions.get_mut(&session) {
                    lease.phase = LeasePhase::Unknown;
                    lease.cleanup_failed = true;
                }
            }
        }
        for (session, lease) in &mut self.sessions {
            for resource in lease.resources.values_mut() {
                if resource.guardian.as_ref() == Some(owner) {
                    if verified_exit {
                        resource.guardian = None;
                    }
                    resource.phase = SessionResourcePhase::Unknown;
                    changed.push(session.clone());
                }
            }
        }
        controls.extend(
            self.controls
                .values()
                .filter(|control| {
                    control
                        .owner_identity()
                        .is_ok_and(|identity| identity == *owner)
                })
                .cloned(),
        );
        changed.sort();
        changed.dedup();
        (changed, controls)
    }
    pub fn begin_check(&mut self, session: &str) -> Option<(Uuid, bool)> {
        let lease = self.sessions.get_mut(session)?;
        if lease.phase == LeasePhase::Live
            && !lease
                .resources
                .values()
                .any(|resource| resource.close_requested)
        {
            return None;
        }
        if lease.check_running {
            lease.check_again = true;
            return None;
        }
        lease.check_running = true;
        let first = lease.phase != LeasePhase::Live && !lease.cleanup_started;
        if first {
            lease.cleanup_started = true;
        }
        Some((lease.generation, first))
    }
    pub fn finish_check(
        &mut self,
        session: &str,
        generation: Uuid,
        engine_done: bool,
        failed: bool,
    ) -> bool {
        let has_requests = self
            .controls
            .values()
            .any(|control| control.session_id() == session);
        let Some(lease) = self.sessions.get_mut(session) else {
            return false;
        };
        if lease.generation != generation {
            return false;
        }
        if failed {
            lease.phase = LeasePhase::Unknown;
            lease.cleanup_failed = true;
        }
        let remove = lease.phase != LeasePhase::Live
            && engine_done
            && !lease.cleanup_failed
            && lease.resources.is_empty()
            && lease.recovery_jobs == 0
            && !has_requests;
        let again = lease.check_again;
        lease.check_running = false;
        lease.check_again = false;
        if remove {
            self.sessions.remove(session);
            if self.retired.len() >= 2048 {
                self.retired.clear();
            }
            self.retired.insert(session.to_owned());
            false
        } else {
            again
        }
    }
    pub fn unused_watches(&mut self) -> Vec<Arc<ProcessOwnerWatch>> {
        let needed: HashSet<_> = self
            .sessions
            .values()
            .flat_map(|lease| {
                std::iter::once(lease.owner.clone()).chain(
                    lease
                        .resources
                        .values()
                        .filter_map(|resource| resource.guardian.clone()),
                )
            })
            .collect();
        let unused: Vec<_> = self
            .watches
            .keys()
            .filter(|owner| !needed.contains(*owner))
            .cloned()
            .collect();
        unused
            .into_iter()
            .filter_map(|owner| self.watches.remove(&owner))
            .collect()
    }
}
