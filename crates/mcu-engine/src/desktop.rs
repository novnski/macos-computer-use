//! Desktop surfaces use one serial owner for remote AX proxies and virtual-display objects.
use crate::{AppTarget, EngineError, RequestControl, focus, intervention, operator};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Arc, mpsc};

/// Agent Desk is outside this release's supported desktop surface.
pub const AGENT_DESK_RELEASE_AVAILABLE: bool = false;

pub(crate) fn require_agent_desk_release() -> Result<(), EngineError> {
    if !AGENT_DESK_RELEASE_AVAILABLE {
        return Err(EngineError::Remote {
            code: "agent_desk_unavailable".into(),
            message:
                "Agent Desk is excluded from this release. No display or window action was sent."
                    .into(),
            outcome: mcu_protocol::Outcome::Refused,
        });
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum DesktopReadOptions {
    Topology {
        limit: usize,
    },
    Placement {
        agent_pids: Vec<i32>,
        limit: usize,
    },
    MenuExtras {
        target: Option<AppTarget>,
        #[serde(default, rename = "includeMenus")]
        include_menus: bool,
        limit: usize,
    },
    Notifications {
        limit: usize,
    },
    Dock,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopActionOptions {
    pub list_id: String,
    pub item_id: String,
    pub operation: DesktopMenuOperation,
    #[serde(default)]
    pub action: DesktopMenuAction,
    #[serde(default)]
    pub route: DesktopMenuRoute,
    #[serde(default)]
    pub path: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopMenuOperation {
    Open,
    Select,
}
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub enum DesktopMenuAction {
    #[default]
    AXPress,
    AXShowMenu,
}
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopMenuRoute {
    #[default]
    OpenMenu,
    AttachedMenu,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentDeskOptions {
    pub action: AgentDeskAction,
    pub target: Option<AppTarget>,
    pub window_id: Option<u32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    #[serde(rename = "hiDPI")]
    pub hi_dpi: Option<bool>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub baseline_window_ids: Vec<u32>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentDeskAction {
    Status,
    Enable,
    Move,
    AdoptLaunched,
    Release,
    Disable,
}

pub(crate) enum DesktopCommand {
    Read(
        DesktopReadOptions,
        Option<Value>,
        RequestControl,
        mpsc::SyncSender<Result<Value, EngineError>>,
    ),
    Action(
        DesktopActionOptions,
        RequestControl,
        mpsc::SyncSender<Result<Value, EngineError>>,
    ),
    Desk(
        AgentDeskOptions,
        RequestControl,
        mpsc::SyncSender<Result<Value, EngineError>>,
    ),
    ReleaseSession(String, mpsc::SyncSender<Result<Value, EngineError>>),
    Cleanup(mpsc::SyncSender<Result<Value, EngineError>>),
    StopTarget(Option<String>),
    Shutdown,
}

pub(crate) struct DesktopRegistry {
    sender: mpsc::Sender<DesktopCommand>,
    active: Arc<std::sync::atomic::AtomicBool>,
}
impl DesktopRegistry {
    pub(crate) fn new(
        operator: Arc<operator::OperatorState>,
        interventions: Arc<intervention::InterventionMonitor>,
        focus: Arc<focus::FocusGuard>,
        foreground: Arc<crate::foreground::ForegroundPolicy>,
    ) -> Self {
        let (sender, receiver) = mpsc::channel();
        let active = Arc::new(std::sync::atomic::AtomicBool::new(true));
        #[cfg(target_os = "macos")]
        crate::native::desktop_spawn(
            receiver,
            operator,
            interventions,
            focus,
            foreground,
            active.clone(),
        );
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (receiver, operator, interventions, focus, foreground);
        }
        Self { sender, active }
    }
    fn call(
        &self,
        control: &RequestControl,
        command: impl FnOnce(mpsc::SyncSender<Result<Value, EngineError>>) -> DesktopCommand,
    ) -> Result<Value, EngineError> {
        control.check_before_dispatch()?;
        let (sender, receiver) = mpsc::sync_channel(1);
        self.sender
            .send(command(sender))
            .map_err(|_| EngineError::Transport("desktop_owner_unavailable".into()))?;
        // The owner retains control/cancellation; a caller never resends an uncertain request.
        loop {
            match receiver.recv_timeout(std::time::Duration::from_millis(10)) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => control.check_after_dispatch()?,
                Err(_) => return Err(EngineError::Transport("desktop_owner_disconnected".into())),
            }
        }
    }
    pub(crate) fn read(
        &self,
        options: DesktopReadOptions,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        self.read_listing_own_item(options, None, control)
    }
    /// `own_status_item` holds the frame of the worker's own visible status item, for a
    /// system-wide status-item list; `None` while it is hidden.
    pub(crate) fn read_listing_own_item(
        &self,
        options: DesktopReadOptions,
        own_status_item: Option<Value>,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        self.call(control, |reply| {
            DesktopCommand::Read(options, own_status_item, control.clone(), reply)
        })
    }
    pub(crate) fn action(
        &self,
        options: DesktopActionOptions,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        self.call(control, |reply| {
            DesktopCommand::Action(options, control.clone(), reply)
        })
    }
    pub(crate) fn desk(
        &self,
        options: AgentDeskOptions,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        if !matches!(options.action, AgentDeskAction::Status) {
            require_agent_desk_release()?;
        }
        self.call(control, |reply| {
            DesktopCommand::Desk(options, control.clone(), reply)
        })
    }
    pub(crate) fn has_active_ownership(&self) -> bool {
        self.active.load(std::sync::atomic::Ordering::Acquire)
    }
    pub(crate) fn cleanup(&self) -> Result<(), EngineError> {
        let control = RequestControl::with_timeout(std::time::Duration::from_secs(8));
        self.call(&control, DesktopCommand::Cleanup).map(|_| ())
    }
    pub(crate) fn release_session(&self, session: &str) -> Result<(), EngineError> {
        let control =
            RequestControl::with_timeout_for_session(std::time::Duration::from_secs(8), session);
        self.call(&control, |reply| {
            DesktopCommand::ReleaseSession(session.into(), reply)
        })
        .map(|_| ())
    }
    pub(crate) fn stop_target(&self, key: Option<&str>) {
        let _ = self
            .sender
            .send(DesktopCommand::StopTarget(key.map(str::to_owned)));
    }
}
impl Drop for DesktopRegistry {
    fn drop(&mut self) {
        // Rust does not join detached native owners at process exit. A normal owner drop
        // therefore waits for restoration before asking the actor to release its objects.
        if self.has_active_ownership() {
            let _ = self.cleanup();
        }
        let _ = self.sender.send(DesktopCommand::Shutdown);
    }
}
