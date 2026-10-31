//! Typed provisional ownership shared by the server and independent browser guardian.
use crate::ProcessOwnerIdentity;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionResourceKind {
    IsolatedBrowser,
    BrowserTask,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SessionResourceRequest {
    Reserve {
        resource_id: Uuid,
        kind: SessionResourceKind,
        #[serde(default)]
        profile_path: Option<PathBuf>,
        #[serde(default)]
        upload_root: Option<PathBuf>,
    },
    Adopt {
        parent_session_id: String,
        resource_id: Uuid,
        lease_token: Uuid,
    },
    Close {
        resource_id: Uuid,
        lease_token: Uuid,
    },
    CleanupAck {
        parent_session_id: String,
        resource_id: Uuid,
        lease_token: Uuid,
    },
    CleanupFailed {
        parent_session_id: String,
        resource_id: Uuid,
        lease_token: Uuid,
        code: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionResourcePhase {
    Reserved,
    Adopted,
    Closing,
    Unknown,
    Released,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionResourceStatus {
    pub resource_id: Uuid,
    pub lease_token: Uuid,
    pub parent_session_id: String,
    pub owner: ProcessOwnerIdentity,
    pub engine_instance_id: Uuid,
    pub phase: SessionResourcePhase,
    pub parent_closing: bool,
    pub owner_exited: bool,
}

/// JSON stdin contract of the app-owned sibling `mcu-browser-host
/// --recover-session-resource`. The helper adopts before any cleanup and acknowledges
/// through the same engine socket only after verified process/profile/upload teardown.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionResourceRecovery {
    pub engine_socket: PathBuf,
    pub lease: SessionResourceStatus,
    pub kind: SessionResourceKind,
    pub profile_path: Option<PathBuf>,
    pub upload_root: Option<PathBuf>,
}
