//! Standalone Chromium native-message and scoped CDP transport, with no JS runtime dependency.
//! Candidate content operations require matching app-owned policy authority and protocol 4.

use std::{fmt, future::Future, pin::Pin, time::Duration};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;

mod artifact;
mod artifact_budget;
mod client;
mod download;
mod download_artifact;
mod gif;
mod hash;
pub mod host;
mod image;
mod image_provenance;
pub use image_provenance::BrowserImageProvenance;
mod inventory;
mod isolated;
mod isolated_cleanup;
mod lifecycle;
pub mod native;
pub mod policy;
mod profile_budget;
pub mod recovery;
mod registry;
mod resource_authority;
mod resource_marker;
mod resources;
mod services;
mod session;
mod session_args;
mod session_connection;
mod snapshot;
mod uploads;
pub use image::BrowserImage;
pub use session::BrowserSession;

pub use client::BrowserClient;
pub use registry::{discover, registry_dir};

pub const MAX_NATIVE_INBOUND: usize = 64 * 1024 * 1024;
pub const MAX_NATIVE_OUTBOUND: usize = 1024 * 1024;
pub const MAX_CDP_MESSAGE: usize = 80 * 1024 * 1024;
pub const NATIVE_CHUNK_BYTES: usize = 384 * 1024;
pub const MAX_PENDING_REQUESTS: usize = 32;
pub const MAX_CLIENTS: usize = 16;
pub const MAX_METADATA_PARAMS: usize = 64 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IsolatedProfile {
    pub profile: String,
    #[serde(rename = "taskId")]
    pub task_id: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct BrowserEndpoint {
    pub pid: u32,
    #[serde(rename = "browserPid")]
    pub browser_pid: u32,
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "protocolVersion")]
    pub protocol_version: u32,
    #[serde(default, rename = "cleanupProtocolVersion")]
    pub cleanup_protocol_version: u32,
    #[serde(default, rename = "policyReady")]
    pub policy_ready: bool,
    #[serde(default, rename = "policyIdentity")]
    pub policy_identity: Option<String>,
    pub port: u16,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub isolated: Option<IsolatedProfile>,
}

impl fmt::Debug for BrowserEndpoint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("BrowserEndpoint")
            .field("pid", &self.pid)
            .field("browser_pid", &self.browser_pid)
            .field("protocol_version", &self.protocol_version)
            .field("port", &self.port)
            .field("isolated", &self.isolated.is_some())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Error)]
pub enum BrowserError {
    #[error("browser_transport_unavailable: {0}")]
    Unavailable(String),
    #[error("browser_scope_denied: {0}")]
    Scope(String),
    #[error("unsupported_api: this browser operation is not implemented")]
    Unsupported,
    #[error("{0}: browser operation refused before dispatch")]
    Policy(&'static str),
    #[error("{code}: browser operation failed; observe before continuing and do not replay")]
    Operation { code: String, uncertain: bool },
    #[error("browser_cancelled: request canceled before dispatch")]
    Cancelled,
    #[error("browser_timeout: request deadline elapsed before dispatch")]
    Timeout,
    #[error("browser_busy: request capacity exhausted; nothing was sent")]
    Busy,
    #[error("browser_outcome_uncertain: {0}; observe again before deciding what to do")]
    Uncertain(String),
    #[error("browser_transport_error: {0}")]
    Transport(String),
    #[error("browser_remote_error: code {code}")]
    Remote { code: i64 },
}

/// Stable adapter contract for mcu-js; callers retain task/tab identity outside method arguments.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BrowserScope {
    pub task_id: String,
    pub tab_id: Option<i64>,
    pub endpoint_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BrowserRequest {
    pub method: String,
    #[serde(default)]
    pub params: Value,
    #[serde(default, rename = "sessionId")]
    pub session_id: Option<String>,
}

#[derive(Clone)]
pub struct BrowserControl {
    /// Whole-call budget, including queue time. Never reset after a request is queued.
    pub deadline: Duration,
    pub cancellation: CancellationToken,
}

impl Default for BrowserControl {
    fn default() -> Self {
        Self {
            deadline: Duration::from_secs(30),
            cancellation: CancellationToken::new(),
        }
    }
}

pub type BrowserFuture<'a> = Pin<Box<dyn Future<Output = Result<Value, BrowserError>> + Send + 'a>>;

pub trait BrowserTransport: Send + Sync {
    fn scope(&self) -> &BrowserScope;
    fn request(&self, request: BrowserRequest, control: BrowserControl) -> BrowserFuture<'_>;
    /// A lagged receiver is explicit evidence of lost events; callers must observe again.
    fn events(&self) -> broadcast::Receiver<Value>;
    fn close(&self);
}

pub(crate) fn valid_identity(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:".contains(&byte))
}

/// Only transport setup, inventory and cleanup are exposed until policy authority is wired in.
/// No nested wrapper, Runtime evaluation, page-content, navigation or input command is accepted.
pub fn transport_method_allowed(method: &str) -> bool {
    matches!(
        method,
        "Browser.getVersion"
            | "Browser.close"
            | "Target.getBrowserContexts"
            | "Target.getTargetInfo"
            | "Target.getTargets"
            | "Target.setDiscoverTargets"
            | "Target.setAutoAttach"
            | "Target.attachToTarget"
            | "Target.detachFromTarget"
            | "MacOSComputerUse.listTabs"
            | "MacOSComputerUse.endTask"
    )
}

pub(crate) fn validate_request_mode(
    request: &BrowserRequest,
    content: bool,
) -> Result<(), BrowserError> {
    if content && request.method == "MacOSComputerUse.rust" && request.session_id.is_none() {
        if !request.params.is_object()
            || request.params.get("policy").is_some()
            || serde_json::to_vec(&request.params)
                .map_err(|_| BrowserError::Unsupported)?
                .len()
                > MAX_METADATA_PARAMS
        {
            return Err(BrowserError::Unsupported);
        }
        return Ok(());
    }
    if !transport_method_allowed(&request.method) || request.session_id.is_some() {
        return Err(BrowserError::Unsupported);
    }
    if !request.params.is_object() && !request.params.is_null() {
        return Err(BrowserError::Transport(
            "CDP params must be an object".into(),
        ));
    }
    if serde_json::to_vec(&request.params)
        .map_err(|_| BrowserError::Transport("invalid params".into()))?
        .len()
        > MAX_METADATA_PARAMS
    {
        return Err(BrowserError::Transport(
            "transport metadata params exceed 64 KiB".into(),
        ));
    }
    Ok(())
}
