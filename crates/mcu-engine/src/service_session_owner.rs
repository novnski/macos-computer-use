//! Actual cleanup is retained after owner death; callbacks recheck it without idle polling.
use crate::session_leases::{LeasePhase, SessionRegistry, error};
use crate::{
    EngineError, LocalEngine, ProcessOwnerEvent, ProcessOwnerIdentity, ProcessOwnerWatch,
    RequestControl, SessionResourceRecovery,
};
use std::path::Path;
use std::sync::Arc;

impl LocalEngine {
    pub(crate) fn session_socket_bound(&self, path: &Path) {
        self.capture_admission
            .with_sessions(|state| state.engine_socket = Some(path.to_owned()));
    }
    pub(crate) fn with_watched_session_owner<T>(
        &self,
        owner: &ProcessOwnerIdentity,
        update: impl FnOnce(&mut SessionRegistry) -> Result<T, EngineError>,
    ) -> Result<T, EngineError> {
        let watch = Arc::new(ProcessOwnerWatch::new(owner)?);
        let mut failed = Vec::new();
        let result = self.capture_admission.with_sessions(|state| {
            let output = update(state)?;
            let needed = state.sessions.values().any(|lease| {
                lease.owner == *owner
                    || lease
                        .resources
                        .values()
                        .any(|resource| resource.guardian.as_ref() == Some(owner))
            });
            if !needed || state.watches.contains_key(owner) {
                return Ok(output);
            }
            state.watches.insert(owner.clone(), watch.clone());
            let engine = self.clone();
            let identity = owner.clone();
            let watched = watch.clone();
            if std::thread::Builder::new()
                .name("mcu-session-owner".into())
                .spawn(move || {
                    let event = watched.wait();
                    if matches!(event, Ok(ProcessOwnerEvent::Cancelled)) {
                        return;
                    }
                    engine.session_owner_ended(&identity, event);
                })
                .is_err()
            {
                state.watches.remove(owner);
                let (sessions, controls) = state.owner_lost(owner, false);
                failed = sessions;
                for control in controls {
                    control.cancel();
                }
                return Err(error(
                    "session_owner_watch_failed",
                    "Owner lifetime could not be supervised; ownership remains unknown",
                ));
            }
            Ok(output)
        });
        for session in failed {
            self.session_cleanup_changed(&session);
        }
        self.cancel_unused_owner_watches();
        result
    }
    pub(crate) fn connect_owned_session(
        &self,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let owner = control.owner_identity()?;
        self.with_watched_session_owner(&owner, |state| {
            self.structured
                .register_session_birth(control.session_id(), || {
                    state.register(control.session_id(), &owner)
                })
        })?;
        self.capture_artifacts.register(control.session_id());
        Ok(())
    }
    fn session_owner_ended(
        &self,
        owner: &ProcessOwnerIdentity,
        event: Result<ProcessOwnerEvent, EngineError>,
    ) {
        let verified = matches!(
            event,
            Ok(ProcessOwnerEvent::Exited | ProcessOwnerEvent::Executed)
        );
        let (sessions, controls) = self.capture_admission.with_sessions(|state| {
            state.watches.remove(owner);
            state.owner_lost(owner, verified)
        });
        // Cancellation happens before cleanup scheduling; closing sessions reject new
        // actions in the same admission state even if their original frame was queued.
        for control in controls {
            control.cancel();
        }
        for session in sessions {
            self.capture_artifacts.close(&session, verified);
            self.session_cleanup_changed(&session);
        }
        self.refresh_presentation();
    }
    pub(crate) fn disconnect_owned_session(
        &self,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let owner = control.owner_identity()?;
        let registered = self
            .capture_admission
            .with_sessions(|state| state.sessions.contains_key(control.session_id()));
        if !registered {
            self.with_watched_session_owner(&owner, |state| {
                state.register(control.session_id(), &owner).map(|_| ())
            })?;
        }
        let controls = self
            .capture_admission
            .with_sessions(|state| state.close(control.session_id(), Some(&owner), false))?;
        for control in controls {
            control.cancel();
        }
        // Record the clean cause now, before the owner process can exit after this reply.
        self.recordings
            .cancel_session(control.session_id(), "session_disconnected");
        self.session_cleanup_changed(control.session_id());
        Ok(())
    }
    /// An action of this turn that still holds input stays ahead of the turn's focus and operator
    /// cleanup. Disconnect needs no such wait: it cancels first and its lease outlives the request.
    /// Another session's holder is no reason to wait, and the wait never contends for the lock.
    pub(crate) fn settle_turn_input(
        &self,
        session: &str,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let own = usize::from(control.session_id() == session);
        let settled = crate::action_lock_health::wait_for_input_release(
            std::time::Duration::from_secs(4),
            || {
                self.capture_admission.with_sessions(|state| {
                    state
                        .controls
                        .values()
                        .filter(|other| other.session_id() == session)
                        .count()
                        > own
                })
            },
        );
        if settled {
            Ok(())
        } else {
            Err(EngineError::AccessibilityActionOutcomeUnknown(
                "turn_action_still_holds_input".into(),
            ))
        }
    }
    fn begin_engine_session_cleanup(&self, session: &str) {
        self.observation_store().forget_session(session);
        self.forget_system_authorities(session);
        self.structured.forget_session(session);
        self.presentation.stop(Some(session), None);
        self.stop_start_placements(session);
        let owner_exited = self.capture_admission.with_sessions(|state| {
            state
                .sessions
                .get(session)
                .is_some_and(|lease| lease.owner_exited)
        });
        self.capture_artifacts.close(session, owner_exited);
        self.recordings.cancel_session(
            session,
            if owner_exited {
                "owner_exited"
            } else {
                "session_disconnected"
            },
        );
        self.cancel_perception_session(session);
        self.workflow_disconnect(session);
        self.focus_guard.release_session(session);
        self.distractions.forget(session);
        self.interventions.release_session(session);
        self.operator.turn_ended(session);
        self.refresh_presentation();
    }
    /// Bounded wait for the disconnected session's recordings, perception jobs, workflows and
    /// launch placements to finish their own teardown. It never cancels or replays anything.
    pub(crate) fn wait_session_quiescent(
        &self,
        session: &str,
        timeout: std::time::Duration,
    ) -> bool {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if self.session_jobs_quiescent(session) {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    fn session_jobs_quiescent(&self, session: &str) -> bool {
        self.recordings.session_cleanup_ready(session)
            && self.perception_session_cleanup_ready(session)
            && !self.has_live_workflow_ownership_for_session(session)
            && self.launch_placements_cleanup_ready(session)
    }
    /// Nonblocking notification called after actual native/workflow teardown and outside
    /// those registry locks. It schedules a bounded check, never performs UI inline.
    pub(crate) fn session_cleanup_changed(&self, session: &str) {
        let Some((generation, first)) = self
            .capture_admission
            .with_sessions(|state| state.begin_check(session))
        else {
            return;
        };
        // Forget owner-bound observation metadata even if the cleanup worker cannot start.
        if first {
            self.observation_store().forget_session(session);
            self.forget_system_authorities(session);
        }
        let engine = self.clone();
        let id = session.to_owned();
        if std::thread::Builder::new()
            .name("mcu-session-cleanup".into())
            .spawn(move || {
                let Ok(active) = engine.capture_admission.enter_session() else {
                    engine.mark_session_cleanup_unknown(&id, generation);
                    return;
                };
                if first {
                    engine.begin_engine_session_cleanup(&id);
                }
                let desktop_pending = engine.capture_admission.with_sessions(|state| {
                    state.sessions.get(&id).is_some_and(|lease| {
                        lease.phase != LeasePhase::Live
                            && !lease.desktop_done
                            && !lease.cleanup_failed
                    })
                });
                // Placement owns native mutation until its actual thread/guards settle.
                // Restore desktop windows only afterwards, never race a cancelled mover.
                let failed = if desktop_pending && engine.launch_placements_cleanup_ready(&id) {
                    match engine.desktop.release_session(&id) {
                        Ok(()) => {
                            engine.capture_admission.with_sessions(|state| {
                                if let Some(lease) = state
                                    .sessions
                                    .get_mut(&id)
                                    .filter(|lease| lease.generation == generation)
                                {
                                    lease.desktop_done = true;
                                }
                            });
                            false
                        }
                        Err(_) => true,
                    }
                } else {
                    false
                };
                let desktop_done = engine.capture_admission.with_sessions(|state| {
                    state
                        .sessions
                        .get(&id)
                        .is_some_and(|lease| lease.desktop_done)
                });
                let quiescent = desktop_done && engine.session_jobs_quiescent(&id);
                let plans = engine.capture_admission.with_sessions(|state| {
                    state.recoverable_resources(&id, crate::lifecycle::instance_id())
                });
                let again = engine
                    .capture_admission
                    .with_sessions(|state| state.finish_check(&id, generation, quiescent, failed));
                for plan in plans {
                    engine.spawn_resource_recovery(plan);
                }
                engine.cancel_unused_owner_watches();
                drop(active);
                engine.refresh_presentation();
                if again {
                    engine.session_cleanup_changed(&id);
                }
            })
            .is_err()
        {
            self.mark_session_cleanup_unknown(session, generation);
        }
    }
    fn mark_session_cleanup_unknown(&self, session: &str, generation: uuid::Uuid) {
        self.capture_admission.with_sessions(|state| {
            if let Some(lease) = state
                .sessions
                .get_mut(session)
                .filter(|lease| lease.generation == generation)
            {
                lease.phase = LeasePhase::Unknown;
                lease.cleanup_failed = true;
                lease.check_running = false;
            }
        });
        self.refresh_presentation();
    }
    pub(crate) fn cancel_unused_owner_watches(&self) {
        let watches = self
            .capture_admission
            .with_sessions(SessionRegistry::unused_watches);
        for watch in watches {
            watch.cancel();
        }
    }
    fn spawn_resource_recovery(&self, recovery: SessionResourceRecovery) {
        let engine = self.clone();
        let failure = recovery.clone();
        if std::thread::Builder::new()
            .name("mcu-resource-recovery".into())
            .spawn(move || {
                let active = engine.capture_admission.enter_session();
                let result = match &active {
                    Ok(_) => engine.run_resource_recovery(&recovery),
                    Err(_) => Err(error(
                        "session_recovery_unavailable",
                        "Recovery could not retain shared admission",
                    )),
                };
                if result.is_err() {
                    engine.resource_recovery_failed(&recovery);
                }
                engine.finish_resource_recovery(&recovery);
                drop(active);
            })
            .is_err()
        {
            self.resource_recovery_failed(&failure);
            self.finish_resource_recovery(&failure);
        }
    }
    fn run_resource_recovery(&self, recovery: &SessionResourceRecovery) -> Result<(), EngineError> {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let bytes = serde_json::to_vec(recovery).map_err(|_| {
            error(
                "session_recovery_unavailable",
                "Cannot encode the bounded recovery descriptor",
            )
        })?;
        if bytes.len() > 16384 {
            return Err(error(
                "session_recovery_unavailable",
                "Recovery descriptor exceeds its bound",
            ));
        }
        let helper = crate::startup_admission::verified_recovery_helper()?;
        let result = (|| {
            let mut child = Command::new(helper.path())
                .arg("--recover-session-resource")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| {
                    error(
                        "session_recovery_unavailable",
                        "Cannot launch the app-owned recovery helper",
                    )
                })?;
            let write_result = child
                .stdin
                .take()
                .ok_or_else(|| {
                    error(
                        "session_recovery_unavailable",
                        "Recovery helper input is unavailable",
                    )
                })
                .and_then(|mut input| {
                    input
                        .write_all(&bytes)
                        .and_then(|()| input.write_all(b"\n"))
                        .map_err(|_| {
                            error(
                                "session_recovery_unavailable",
                                "Recovery helper input failed",
                            )
                        })
                });
            // Reap our own child even after a failed stdin write. It may acknowledge cleanup
            // only through its adopted kernel identity; stdout never releases ownership.
            let status = child.wait().map_err(|_| {
                error(
                    "session_recovery_unavailable",
                    "Cannot reap the recovery helper",
                )
            })?;
            write_result?;
            if !status.success() {
                return Err(error(
                    "session_recovery_unconfirmed",
                    "The helper did not confirm actual resource cleanup",
                ));
            }
            let acknowledged = self.capture_admission.with_sessions(|state| {
                state
                    .sessions
                    .get(&recovery.lease.parent_session_id)
                    .is_none_or(|lease| {
                        lease
                            .resources
                            .get(&recovery.lease.resource_id)
                            .is_none_or(|resource| resource.token != recovery.lease.lease_token)
                    })
            });
            if !acknowledged {
                return Err(error(
                    "session_recovery_unconfirmed",
                    "The helper exited without a resource cleanup acknowledgment",
                ));
            }
            Ok(())
        })();
        // Snapshot deletion and owned-child reaping are part of shared admission too.
        helper.cleanup()?;
        result
    }
    fn resource_recovery_failed(&self, recovery: &SessionResourceRecovery) {
        self.capture_admission.with_sessions(|state| {
            if let Some(lease) = state.sessions.get_mut(&recovery.lease.parent_session_id) {
                if let Some(resource) = lease
                    .resources
                    .get_mut(&recovery.lease.resource_id)
                    .filter(|resource| resource.token == recovery.lease.lease_token)
                {
                    resource.phase = crate::SessionResourcePhase::Unknown;
                } else {
                    lease.cleanup_failed = true;
                    lease.phase = LeasePhase::Unknown;
                }
            }
        });
        self.refresh_presentation();
    }
    fn finish_resource_recovery(&self, recovery: &SessionResourceRecovery) {
        let pending = self.capture_admission.with_sessions(|state| {
            state.active_recoveries = state.active_recoveries.saturating_sub(1);
            if let Some(lease) = state.sessions.get_mut(&recovery.lease.parent_session_id) {
                lease.recovery_jobs = lease.recovery_jobs.saturating_sub(1);
            }
            state
                .sessions
                .iter()
                .filter(|(_, lease)| {
                    lease.phase != LeasePhase::Live
                        || lease
                            .resources
                            .values()
                            .any(|resource| resource.close_requested)
                })
                .map(|(session, _)| session.clone())
                .collect::<Vec<_>>()
        });
        for session in pending {
            self.session_cleanup_changed(&session);
        }
    }
}
