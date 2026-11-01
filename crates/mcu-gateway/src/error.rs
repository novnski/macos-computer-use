use std::time::Duration;

use thiserror::Error;

use crate::config::ConfigError;

#[derive(Debug, Error)]
pub enum GatewayError {
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error("gateway I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("gateway JSON failed: {0}")]
    Json(#[from] serde_json::Error),
    #[error("gateway frame failed: {0}")]
    Frame(String),
    #[error("gateway timed out after {0:?}; action outcome unknown. Do not replay")]
    Timeout(Duration),
    #[error("gateway request cancelled; active action outcome may be unknown. Do not replay")]
    Cancelled,
    #[error("gateway disconnected; action outcome unknown. Do not replay")]
    Disconnected,
    #[error("gateway daemon rejected the request: {0}")]
    Daemon(String),
    #[error("gateway returned an invalid reply")]
    InvalidReply,
    #[error(
        "gateway runtime identity mismatch; existing sessions were preserved. Use a distinct gateway directory or explicitly stop the old daemon before switching backend/build/socket"
    )]
    RuntimeMismatch,
}

impl GatewayError {
    pub fn connection_absent(&self) -> bool {
        matches!(
            self,
            Self::Io(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                )
        )
    }
}
