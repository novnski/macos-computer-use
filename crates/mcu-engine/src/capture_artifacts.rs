//! Immutable encoded capture files. This module never creates observation authority.
use crate::EngineError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{Arc, Mutex, atomic::AtomicBool},
    time::{Duration, Instant},
};
use uuid::Uuid;

// Production remains disabled until the integrated VM acceptance is recorded.
pub(crate) const PRODUCTION_ENABLED: bool = false;

#[path = "capture_artifact_files.rs"]
mod files;
#[path = "capture_artifact_gate.rs"]
pub(crate) mod gate;
#[path = "capture_artifact_read.rs"]
mod read;
pub use read::read_capture_artifact;

const IMAGE_BYTES: usize = 16 * 1024 * 1024;
const SESSION_BYTES: usize = 64 * 1024 * 1024;
const GLOBAL_BYTES: usize = 128 * 1024 * 1024;
const SESSION_IMAGES: usize = 50;
const GLOBAL_IMAGES: usize = 128;
const SESSION_READS: usize = 32;
const GLOBAL_READS: usize = 128;
const GLOBAL_RELEASED_LEASES: usize = 512;
const SESSION_RELEASED_LEASES: usize = 128;
const LIFETIME: Duration = Duration::from_secs(120);

fn error(code: &str, message: &str) -> EngineError {
    crate::perception::error(code, message)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureArtifact {
    pub artifact_id: Uuid,
    pub engine_instance_id: String,
    pub mime_type: String,
    pub byte_length: usize,
    pub sha256: String,
    pub pixel_width: u32,
    pub pixel_height: u32,
    pub capture_id: String,
    pub captured_at: String,
    pub privacy_revision: String,
    pub expires_in_ms: u64,
    pub expires_at: String,
    /// Private source binding, kept separate from the public image metadata.
    pub source_app: serde_json::Value,
    #[serde(default)]
    pub source_bindings: Vec<crate::CaptureSourceBinding>,
    /// The original typed capture metadata, excluding its binary body.
    pub metadata: serde_json::Value,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactFileIdentity {
    pub device: u64,
    pub inode: u64,
    pub uid: u32,
    pub length: u64,
}

/// Internal wire reply only. Never include this value in public image metadata.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureArtifactLease {
    pub token: Uuid,
    pub artifact: CaptureArtifact,
    pub path: PathBuf,
    pub directory: ArtifactFileIdentity,
    pub file: ArtifactFileIdentity,
}

struct Entry {
    owner: String,
    artifact: CaptureArtifact,
    identity: Option<ArtifactFileIdentity>,
    created: Instant,
    available: bool,
    revoked: bool,
    writing: bool,
    deleting: bool,
}
struct Lease {
    owner: String,
    artifact_id: Uuid,
    bytes: usize,
}
struct State {
    privacy_revision: String,
    live_sessions: HashSet<String>,
    entries: HashMap<Uuid, Entry>,
    leases: HashMap<Uuid, Lease>,
    released_leases: HashMap<(String, Uuid), Instant>,
    cleanup_failures: u64,
    fail_next_publish: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureArtifactStatus {
    pub images: usize,
    pub stored_bytes: usize,
    pub active_reads: usize,
    pub leased_bytes: usize,
    pub unavailable_images: usize,
    pub cleanup_failures: u64,
    pub writing_images: usize,
    pub held_writers: usize,
    pub policy_reader_held: bool,
    pub capture_result_held: bool,
}

#[derive(Clone)]
pub struct CaptureArtifactStore {
    instance: String,
    root: PathBuf,
    directory: Arc<File>,
    directory_identity: ArtifactFileIdentity,
    _lock: Arc<File>,
    state: Arc<Mutex<State>>,
    cleanup_running: Arc<AtomicBool>,
    cleanup_pending: Arc<AtomicBool>,
    publication_gate: Arc<gate::PublicationGate>,
}

impl CaptureArtifactStore {
    /// `root` must be the dedicated directory of one verified engine instance.
    /// Parent components must exist. The leaf is exclusively created if absent.
    pub fn new(
        root: PathBuf,
        instance: String,
        privacy_revision: String,
    ) -> Result<Self, EngineError> {
        let directory = files::open_directory(&root, true)?;
        let directory_identity = files::directory_identity(&directory)?;
        let lock = files::lock_new_root(&directory)?;
        Ok(Self {
            instance,
            root,
            directory: Arc::new(directory),
            directory_identity,
            _lock: Arc::new(lock),
            cleanup_running: Arc::new(AtomicBool::new(false)),
            cleanup_pending: Arc::new(AtomicBool::new(false)),
            publication_gate: Arc::new(gate::PublicationGate::default()),
            state: Arc::new(Mutex::new(State {
                privacy_revision,
                live_sessions: HashSet::new(),
                entries: HashMap::new(),
                leases: HashMap::new(),
                released_leases: HashMap::new(),
                cleanup_failures: 0,
                fail_next_publish: None,
            })),
        })
    }

    pub(crate) fn for_instance(instance: String, revision: String) -> Result<Self, EngineError> {
        let parent = std::env::temp_dir()
            .canonicalize()
            .map_err(files::io_error)?;
        let prefix = format!("mcu-capture-v1-{}-", unsafe { libc::geteuid() });
        files::recover_roots(&parent, &prefix)?;
        Self::new(
            parent.join(format!("{prefix}{instance}")),
            instance,
            revision,
        )
    }

    pub(crate) fn diagnostic_expire(&self, owner: &str, id: Option<Uuid>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (key, entry) in &mut state.entries {
            if entry.owner == owner && id.is_none_or(|id| id == *key) {
                entry.created = Instant::now()
                    .checked_sub(LIFETIME)
                    .unwrap_or(entry.created);
            }
        }
        Self::expire_locked(&mut state);
        drop(state);
        self.request_cleanup();
    }

    pub(crate) fn diagnostic_fail_next_publish(&self, owner: &str) {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .fail_next_publish = Some(owner.into());
    }
    pub(crate) fn diagnostic_hold_next_publish(&self, owner: &str) {
        self.publication_gate.hold(owner);
    }
    pub(crate) fn diagnostic_release_publish(&self, owner: &str) {
        self.publication_gate.release(owner);
    }

    /// Call only after the canonical owner registry accepted session enrollment.
    pub fn register_session(&self, owner: &str) {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .live_sessions
            .insert(owner.into());
    }

    /// Call immediately before handing bytes to a public consumer. This check
    /// does not renew the grant, its artifact or any action authority.
    pub fn validate_lease(
        &self,
        owner: &str,
        token: Uuid,
        privacy_revision: &str,
    ) -> Result<(), EngineError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let lease = state
            .leases
            .get(&token)
            .filter(|lease| lease.owner == owner)
            .ok_or_else(|| error("capture_artifact_unavailable", "capture read lease expired"))?;
        let entry = state
            .entries
            .get(&lease.artifact_id)
            .ok_or_else(|| error("capture_artifact_unavailable", "capture read lease expired"))?;
        if state.privacy_revision != privacy_revision
            || entry.artifact.privacy_revision != privacy_revision
            || !state.live_sessions.contains(owner)
            || entry.revoked
        {
            return Err(error(
                "capture_artifact_unavailable",
                "capture publication is no longer allowed",
            ));
        }
        // Time expiry denies new acquisitions. An already acquired reader can
        // finish unless owner/policy was revoked while it held the grant.
        Ok(())
    }

    pub(crate) fn lease_descriptor(
        &self,
        owner: &str,
        token: Uuid,
    ) -> Result<CaptureArtifact, EngineError> {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let lease = state
            .leases
            .get(&token)
            .filter(|lease| lease.owner == owner)
            .ok_or_else(|| {
                error(
                    "capture_artifact_unavailable",
                    "capture lease is unavailable",
                )
            })?;
        state
            .entries
            .get(&lease.artifact_id)
            .map(|entry| entry.artifact.clone())
            .ok_or_else(|| {
                error(
                    "capture_artifact_unavailable",
                    "capture artifact is unavailable",
                )
            })
    }

    pub fn release(&self, owner: &str, token: Uuid) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let had_lease = state
            .leases
            .get(&token)
            .is_some_and(|lease| lease.owner == owner);
        if had_lease {
            state.leases.remove(&token);
        }
        Self::expire_locked(&mut state);
        let key = (owner.to_owned(), token);
        let owner_released = state
            .released_leases
            .keys()
            .filter(|(session, _)| session == owner)
            .count();
        if !had_lease
            && (state.released_leases.contains_key(&key)
                || (state.released_leases.len() < GLOBAL_RELEASED_LEASES
                    && owner_released < SESSION_RELEASED_LEASES))
        {
            state
                .released_leases
                .entry(key)
                .or_insert_with(Instant::now);
        }
        drop(state);
        self.request_cleanup();
    }

    pub(crate) fn revoke_artifact(&self, owner: &str, id: Uuid) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = state
            .entries
            .get_mut(&id)
            .filter(|entry| entry.owner == owner)
        {
            entry.available = false;
            entry.revoked = true;
        }
        Self::expire_locked(&mut state);
        drop(state);
        self.request_cleanup();
    }

    /// Forget only this owner's available payload. Reader pins remain untouched.
    pub(crate) fn discard_artifact(
        &self,
        owner: &str,
        instance: &str,
        id: Uuid,
    ) -> Result<(), EngineError> {
        if instance != self.instance {
            return Err(error(
                "capture_artifact_unavailable",
                "capture artifact is unavailable",
            ));
        }
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Self::expire_locked(&mut state);
        let entry = state
            .entries
            .get_mut(&id)
            .filter(|entry| entry.owner == owner && entry.available)
            .ok_or_else(|| {
                error(
                    "capture_artifact_unavailable",
                    "capture artifact is unavailable",
                )
            })?;
        entry.available = false;
        // Discard blocks new readers; existing granted readers may finish.
        drop(state);
        self.request_cleanup();
        Ok(())
    }
    pub fn invalidate_session(&self, owner: &str, owner_exited: bool) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.live_sessions.remove(owner);
        state
            .released_leases
            .retain(|(session, _), _| session != owner);
        for entry in state
            .entries
            .values_mut()
            .filter(|entry| entry.owner == owner)
        {
            entry.available = false;
            entry.revoked = true;
        }
        if owner_exited {
            state.leases.retain(|_, lease| lease.owner != owner);
        }
        Self::expire_locked(&mut state);
        drop(state);
        self.request_cleanup();
    }

    pub fn update_privacy(&self, revision: String) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.privacy_revision != revision {
            state.privacy_revision = revision;
            for entry in state.entries.values_mut() {
                entry.available = false;
                entry.revoked = true;
            }
        }
        Self::expire_locked(&mut state);
        drop(state);
        self.request_cleanup();
    }

    pub fn status(&self) -> CaptureArtifactStatus {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Self::expire_locked(&mut state);
        drop(state);
        self.request_cleanup();
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        CaptureArtifactStatus {
            images: state.entries.len(),
            stored_bytes: state
                .entries
                .values()
                .map(|entry| entry.artifact.byte_length)
                .sum(),
            active_reads: state.leases.len(),
            leased_bytes: state.leases.values().map(|lease| lease.bytes).sum(),
            unavailable_images: state
                .entries
                .values()
                .filter(|entry| !entry.available)
                .count(),
            cleanup_failures: state.cleanup_failures,
            writing_images: state.entries.values().filter(|entry| entry.writing).count(),
            held_writers: self.publication_gate.waiting(),
            policy_reader_held: false,
            capture_result_held: false,
        }
    }
    pub(crate) fn session_reads(&self, owner: &str) -> usize {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .leases
            .values()
            .filter(|lease| lease.owner == owner)
            .count()
    }
}

include!("capture_artifact_publication.inc.rs");
include!("capture_artifact_cleanup.inc.rs");
