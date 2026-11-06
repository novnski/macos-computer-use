use serde::{Deserialize, Serialize};

use crate::{AppTarget, EngineError, LocalEngine, RequestControl, RunningApplication};

/// Read-only authority from the app that owns Pause/Stop and the user's application policy.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPolicy {
    pub app: RunningApplication,
    pub blocked_sites: Vec<String>,
}

impl LocalEngine {
    pub(crate) fn browser_policy(
        &self,
        browser_pid: i32,
        isolated: bool,
        control: &RequestControl,
    ) -> Result<BrowserPolicy, EngineError> {
        control.check_before_dispatch()?;
        self.operator.require_allowed(control.session_id(), None)?;
        if browser_pid <= 0 {
            return Err(EngineError::InvalidInput("invalid browser pid".into()));
        }
        let app = match crate::native::resolve_target(&AppTarget::Pid { pid: browser_pid }) {
            Err(EngineError::ApplicationNotFound) if isolated => {
                crate::native::resolve_headless_browser(browser_pid)?
            }
            resolved => resolved?,
        };
        self.require_operator(control, &app)?;
        let blocked_sites = crate::native::browser_blocked_sites()?;
        control.check_before_dispatch()?;
        Ok(BrowserPolicy { app, blocked_sites })
    }
}
