use mcu_protocol::TraceContext;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RuntimePacket {
    #[serde(default)]
    pub runtime_identity: Option<String>,
    #[serde(flatten)]
    pub packet: Packet,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Packet {
    Catalog {
        trace: TraceContext,
    },
    Open {
        trace: TraceContext,
        #[serde(skip_serializing_if = "Option::is_none")]
        client: Option<String>,
    },
    Call {
        trace: TraceContext,
        session_id: String,
        name: String,
        #[serde(default)]
        args: Map<String, Value>,
        timeout_ms: u64,
    },
    Close {
        trace: TraceContext,
        session_id: String,
    },
    Status {
        trace: TraceContext,
    },
    Stop {
        trace: TraceContext,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DaemonMessage {
    Progress {
        progress: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        total: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
    Elicit {
        id: u64,
        params: Value,
    },
    Reply {
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

impl DaemonMessage {
    pub fn success(value: impl Serialize) -> Result<Self, serde_json::Error> {
        Ok(Self::Reply {
            ok: true,
            data: Some(serde_json::to_value(value)?),
            error: None,
        })
    }

    pub fn failure(error: impl Into<String>) -> Self {
        Self::Reply {
            ok: false,
            data: None,
            error: Some(error.into()),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElicitAnswer {
    pub id: u64,
    pub result: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OpenedSession {
    #[serde(rename = "session_id")]
    pub session_id: String,
    #[serde(rename = "serverPid")]
    pub server_pid: u32,
    #[serde(rename = "daemonPid")]
    pub daemon_pid: u32,
    #[serde(rename = "idleTimeoutMs")]
    pub idle_timeout_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayStatus {
    pub pid: u32,
    pub sessions: usize,
    pub idle_ms: u64,
    pub runtime: &'static str,
    pub session_runtime: &'static str,
    pub runtime_identity: String,
}
