//! Process ownership and idle shutdown. CaptureAdmission is the sole admission lock.
use crate::{EngineError, LocalEngine, RequestControl};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum LifecycleRequest {
    Status,
    ShutdownIfIdle {
        #[serde(rename = "expectedInstanceId")]
        expected_instance_id: Uuid,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LifecycleStatus {
    pub pid: u32,
    pub build_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_build_id: Option<String>,
    pub instance_id: Uuid,
    pub busy: bool,
    pub active_requests: usize,
    pub active_sessions: usize,
    pub pending_capture_confirmation: bool,
    pub stopping: bool,
    pub accepted: bool,
}

struct ProcessIdentity {
    instance_id: Uuid,
    build_id: Result<String, String>,
    source_build_id: Option<String>,
}

fn process_identity() -> &'static ProcessIdentity {
    static IDENTITY: OnceLock<ProcessIdentity> = OnceLock::new();
    IDENTITY.get_or_init(|| ProcessIdentity {
        instance_id: Uuid::new_v4(),
        build_id: executable_sha256().map_err(|error| error.to_string()),
        source_build_id: source_build_id(),
    })
}

fn executable_sha256() -> std::io::Result<String> {
    let mut file = std::fs::File::open(std::env::current_exe()?)?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 65_536];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(format!("{:x}", digest.finalize()))
}

#[cfg(target_os = "macos")]
fn source_build_id() -> Option<String> {
    use core_foundation::{bundle::CFBundle, string::CFString};
    CFBundle::main_bundle()
        .info_dictionary()
        .find(CFString::new("MacOSComputerUseBuildID"))
        .and_then(|value| value.downcast::<CFString>())
        .map(|value| value.to_string())
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
}

#[cfg(not(target_os = "macos"))]
fn source_build_id() -> Option<String> {
    None
}

pub(crate) struct LifecycleState {
    sessions: Mutex<HashSet<String>>,
    accepted: AtomicBool,
    exit_ready: AtomicBool,
}
impl Default for LifecycleState {
    fn default() -> Self {
        // Capture executable identity while constructing the engine, before socket admission.
        let _ = process_identity();
        Self {
            sessions: Mutex::new(HashSet::new()),
            accepted: AtomicBool::new(false),
            exit_ready: AtomicBool::new(false),
        }
    }
}
impl LifecycleState {
    pub(crate) fn connect(&self, session: &str) -> Result<(), EngineError> {
        if session.is_empty()
            || session.len() > 128
            || !session.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_' | b':')
            })
        {
            return Err(crate::perception::error(
                "invalid_input",
                "A connected engine session must have a bounded identifier",
            ));
        }
        let mut sessions = self
            .sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !sessions.contains(session) && sessions.len() >= 1024 {
            return Err(crate::perception::error(
                "engine_session_capacity",
                "The engine has reached its connected-session capacity",
            ));
        }
        sessions.insert(session.to_owned());
        Ok(())
    }
    pub(crate) fn disconnect(&self, session: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(session);
    }
    pub(crate) fn accepted(&self) -> bool {
        self.accepted.load(Ordering::Acquire)
    }
    fn active_sessions(&self) -> usize {
        self.sessions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .len()
    }
}

impl LocalEngine {
    /// Passive process readback: never enters admission, registers a session or prompts.
    pub fn lifecycle_status(&self) -> Result<LifecycleStatus, EngineError> {
        let identity = process_identity();
        let build_id = identity.build_id.as_ref().map_err(|error| {
            crate::perception::error(
                "lifecycle_identity_unavailable",
                &format!("Executable identity could not be read: {error}"),
            )
        })?;
        Ok(self.capture_admission.inspect(|active_requests, stopping| {
            let active_sessions = self.lifecycle.active_sessions();
            let pending_capture_confirmation = self.operator_capture_confirmation_pending();
            LifecycleStatus {
                pid: std::process::id(),
                build_id: build_id.clone(),
                source_build_id: identity.source_build_id.clone(),
                instance_id: identity.instance_id,
                busy: active_requests != 0
                    || active_sessions != 0
                    || pending_capture_confirmation
                    || self.lifecycle_background_work(),
                active_requests,
                active_sessions,
                pending_capture_confirmation,
                stopping,
                accepted: false,
            }
        }))
    }

    /// Read only atomics/owned state while holding admission. Background acquisition must
    /// start under that same admission; cleanup retains its liveness until acknowledged.
    pub(crate) fn lifecycle_background_work(&self) -> bool {
        let busy = self.recordings.has_active()
            || self.has_live_workflow_ownership()
            || self.desktop_has_active_ownership();
        #[cfg(target_os = "macos")]
        let busy = busy
            || crate::perception_native::has_jobs()
            || crate::native::pending_capture_jobs() > 0;
        busy
    }

    pub(crate) fn lifecycle_idle(&self) -> bool {
        self.lifecycle.active_sessions() == 0
            && !self.operator_capture_confirmation_pending()
            && !self.lifecycle_background_work()
    }

    pub(crate) fn handle_lifecycle(
        &self,
        request: LifecycleRequest,
        control: &RequestControl,
    ) -> Result<LifecycleStatus, EngineError> {
        control.check_before_dispatch()?;
        match request {
            LifecycleRequest::Status => self.lifecycle_status(),
            LifecycleRequest::ShutdownIfIdle {
                expected_instance_id,
            } => {
                // Validate executable identity before changing the sole admission gate.
                let status = self.lifecycle_status()?;
                if status.instance_id != expected_instance_id {
                    return Err(crate::perception::error(
                        "lifecycle_instance_mismatch",
                        "The engine instance changed; read status before deciding what to do",
                    ));
                }
                let admitted = self.capture_admission.prepare_restart(|| {
                    if !self.lifecycle_idle() {
                        return false;
                    }
                    self.lifecycle.accepted.store(true, Ordering::Release);
                    true
                });
                // Busy is a normal, inspectable refusal. A concurrent winner never grants a
                // second accepted response; only its original reply can release exit readiness.
                let mut status = self.lifecycle_status()?;
                status.accepted = admitted.is_ok();
                Ok(status)
            }
        }
    }

    /// The app exits only after the transport attempted and drained the accepted reply.
    pub fn lifecycle_exit_ready(&self) -> bool {
        self.lifecycle.exit_ready.load(Ordering::Acquire)
    }

    pub(crate) fn lifecycle_reply_drained(&self, instance_id: Uuid) {
        if instance_id == process_identity().instance_id && self.lifecycle.accepted() {
            self.lifecycle.exit_ready.store(true, Ordering::Release);
            self.refresh_presentation();
        }
    }
}
