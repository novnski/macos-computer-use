use crate::BrowserError;
use mcu_engine::{
    EngineRequest, EngineResponse, EngineSocketClient, RequestControl, SessionResourceRequest,
    SessionResourceStatus,
};
use mcu_protocol::TraceContext;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
#[derive(Clone)]
pub(crate) struct ResourceAuthority {
    pub socket: PathBuf,
    pub parent: String,
    identity: String,
}
impl ResourceAuthority {
    pub(crate) fn new(socket: &Path, parent: String) -> Result<Self, BrowserError> {
        let identity = mcu_engine::engine_socket_identity(socket)
            .map_err(|_| BrowserError::Policy("browser_requires_connected_engine"))?;
        Ok(Self {
            socket: socket.to_path_buf(),
            parent,
            identity,
        })
    }
    pub(crate) fn request(
        &self,
        request: SessionResourceRequest,
        guardian: bool,
    ) -> Result<SessionResourceStatus, BrowserError> {
        if mcu_engine::engine_socket_identity(&self.socket)
            .ok()
            .as_deref()
            != Some(self.identity.as_str())
        {
            return Err(BrowserError::Policy("browser_policy_changed"));
        }
        let resource_id = match &request {
            SessionResourceRequest::Reserve { resource_id, .. }
            | SessionResourceRequest::Adopt { resource_id, .. }
            | SessionResourceRequest::Close { resource_id, .. }
            | SessionResourceRequest::CleanupAck { resource_id, .. }
            | SessionResourceRequest::CleanupFailed { resource_id, .. } => *resource_id,
        };
        let session = if guardian {
            format!("guardian-{resource_id}")
        } else {
            self.parent.clone()
        };
        let engine = EngineSocketClient::with_limits(
            self.socket.clone(),
            Duration::from_secs(3),
            mcu_engine::DEFAULT_ENGINE_FRAME_BYTES,
        );
        match engine.handle_with_id(
            uuid::Uuid::new_v4(),
            EngineRequest::SessionResource(request),
            TraceContext::root(),
            RequestControl::with_timeout_for_session(Duration::from_secs(3), session),
        ) {
            Ok(EngineResponse::SessionResource(status)) => Ok(status),
            _ => Err(BrowserError::Uncertain(
                "browser resource lease was not confirmed; do not replay browser input".into(),
            )),
        }
    }
}
