//! Engine socket envelopes. Payloads belong to the caller; this crate has no native engine dependency.
use crate::{Outcome, TraceContext};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Session destination reported by Health. The socket peer may be a relay.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOwner {
    pub pid: i32,
    pub process_start: u64,
    pub instance_id: Uuid,
}

// Bind within a required field so a legacy receiver rejects the frame instead of ignoring
// an unknown optional field. Unbound callers retain the legacy scalar representation.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum EngineTarget<T> {
    Bound {
        id: T,
        #[serde(rename = "expectedOwner")]
        expected_owner: EngineOwner,
    },
    Unbound(T),
}

impl<T> EngineTarget<T> {
    pub fn new(id: T, expected_owner: Option<EngineOwner>) -> Self {
        match expected_owner {
            Some(expected_owner) => Self::Bound { id, expected_owner },
            None => Self::Unbound(id),
        }
    }

    pub fn into_parts(self) -> (T, Option<EngineOwner>) {
        match self {
            Self::Bound { id, expected_owner } => (id, Some(expected_owner)),
            Self::Unbound(id) => (id, None),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum EngineMessage<Request> {
    Call {
        id: Uuid,
        trace: Box<TraceContext>,
        timeout_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deadline_monotonic_ns: Option<u64>,
        session_id: EngineTarget<String>,
        #[serde(default)]
        input_wait_ms: u64,
        #[serde(default)]
        activity_client: Option<String>,
        #[serde(default)]
        activity_summary: Option<String>,
        #[serde(default, skip_serializing_if = "is_false")]
        progress: bool,
        #[serde(default, skip_serializing_if = "is_false")]
        capture_artifact_v1: bool,
        request: Box<Request>,
    },
    Cancel {
        id: EngineTarget<Uuid>,
    },
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EngineProgressFrame<Progress> {
    pub id: Uuid,
    pub progress: Progress,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineFailure {
    pub code: String,
    pub message: String,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineReply<Response> {
    pub id: Uuid,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub owner_binding: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Response>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<EngineFailure>,
}

impl<Response> EngineReply<Response> {
    pub fn success(id: Uuid, data: Response) -> Self {
        Self {
            id,
            ok: true,
            owner_binding: false,
            data: Some(data),
            error: None,
        }
    }

    pub fn failure(id: Uuid, code: &str, message: String, outcome: Outcome) -> Self {
        Self {
            id,
            ok: false,
            owner_binding: false,
            data: None,
            error: Some(EngineFailure {
                code: code.to_string(),
                message,
                outcome,
                details: None,
            }),
        }
    }
}
