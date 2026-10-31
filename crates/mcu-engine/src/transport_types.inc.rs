#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum EngineMessage {
    Call {
        id: Uuid,
        trace: Box<TraceContext>,
        timeout_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        deadline_monotonic_ns: Option<u64>,
        session_id: String,
        #[serde(default)]
        input_wait_ms: u64,
        #[serde(default)]
        activity_client: Option<String>,
        #[serde(default)]
        activity_summary: Option<String>,
        request: Box<EngineRequest>,
    },
    Cancel {
        id: Uuid,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineFailure {
    code: String,
    message: String,
    outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    details: Option<serde_json::Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineReply {
    id: Uuid,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<EngineResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<EngineFailure>,
}

impl EngineReply {
    fn success(id: Uuid, data: EngineResponse) -> Self {
        Self {
            id,
            ok: true,
            data: Some(data),
            error: None,
        }
    }

    fn failure(id: Uuid, code: &str, message: String, outcome: Outcome) -> Self {
        Self {
            id,
            ok: false,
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

