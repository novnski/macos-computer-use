//! Private capture data operations carried by the ordinary owner-bound engine wire.
use crate::CaptureArtifactLease;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CaptureArtifactOperation {
    Acquire {
        artifact_id: Uuid,
        engine_instance_id: String,
        lease_id: Uuid,
    },
    Discard {
        artifact_id: Uuid,
        engine_instance_id: String,
    },
    Validate {
        token: Uuid,
    },
    Release {
        token: Uuid,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CaptureArtifactResult {
    Lease { lease: Box<CaptureArtifactLease> },
    Validated,
    Released,
    Discarded,
}

/// Available only behind the engine's existing immutable private-VM diagnostic gate.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum CaptureArtifactDiagnostic {
    Status,
    HoldNextPolicyRead,
    ReleasePolicyRead,
    ProbePolicy,
    HoldAfterCapture,
    ReleaseAfterCapture,
    Expire {
        #[serde(default)]
        artifact_id: Option<Uuid>,
    },
    FailNextPublish,
    HoldNextPublish,
    ReleasePublish,
    SetExcluded {
        key: String,
        excluded: bool,
    },
}
