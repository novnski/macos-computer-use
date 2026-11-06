use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardEntry {
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ClipboardItem {
    pub entries: Vec<ClipboardEntry>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ClipboardOperation {
    Read,
    ReadText,
    Write { items: Vec<ClipboardItem> },
    WriteText { text: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClipboardOptions {
    pub operation: ClipboardOperation,
    #[serde(default)]
    pub browser_pid: Option<i32>,
    #[serde(default)]
    pub authority: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub items: Option<Vec<ClipboardItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<serde_json::Value>,
}

impl crate::LocalEngine {
    pub(crate) fn clipboard_request(
        &self,
        options: ClipboardOptions,
        control: &crate::RequestControl,
    ) -> Result<ClipboardResult, crate::EngineError> {
        use crate::EngineError;
        self.operator.require_allowed(control.session_id(), None)?;
        match (options.browser_pid, options.authority.as_deref()) {
            (Some(pid), Some(authority)) => {
                let socket = std::env::var_os("MACOS_COMPUTER_USE_ENGINE_SOCKET")
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(crate::default_engine_socket);
                if crate::engine_socket_identity(&socket).ok().as_deref() != Some(authority) {
                    return Err(EngineError::InvalidInput(
                        "browser engine pairing changed; reconnect and observe".into(),
                    ));
                }
                self.browser_policy(pid, false, control)?;
            }
            (None, None) => {}
            _ => {
                return Err(EngineError::InvalidInput(
                    "browser clipboard requires both browserPid and authority".into(),
                ));
            }
        }
        control.check_before_dispatch()?;
        #[cfg(target_os = "macos")]
        {
            crate::clipboard_process::perform(&options.operation, control)
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(EngineError::UnsupportedPlatform)
        }
    }
}

impl std::fmt::Debug for ClipboardEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipboardEntry")
            .field("mime_type", &self.mime_type)
            .field("content", &"[REDACTED]")
            .finish()
    }
}

impl std::fmt::Debug for ClipboardOperation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Read => "Read",
            Self::ReadText => "ReadText",
            Self::Write { .. } => "Write([REDACTED])",
            Self::WriteText { .. } => "WriteText([REDACTED])",
        })
    }
}
