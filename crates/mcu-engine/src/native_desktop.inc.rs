use super::desktop::{
    AgentDeskAction, AgentDeskOptions, DesktopActionOptions, DesktopCommand, DesktopMenuAction,
    DesktopMenuOperation, DesktopMenuRoute, DesktopReadOptions,
};
use serde_json::{Value as DesktopValue, json};

pub(super) fn desktop_spawn(
    receiver: std::sync::mpsc::Receiver<DesktopCommand>,
    operator: std::sync::Arc<super::operator::OperatorState>,
    interventions: std::sync::Arc<super::intervention::InterventionMonitor>,
    focus: std::sync::Arc<super::focus::FocusGuard>,
    foreground: std::sync::Arc<super::foreground_policy::ForegroundPolicy>,
    active: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    let _ = std::thread::Builder::new()
        .name("mcu-desktop-owner".into())
        .spawn(move || {
            let mut owner = DesktopOwner::new(operator, interventions, focus, foreground);
            objc2::rc::autoreleasepool(|_| owner.recover_desk());
            owner.desk.release_journal_if_idle();
            active.store(owner.has_active(), Ordering::Release);
            // The sweep (escape guard, lost desk, pointer report) runs on a deadline, not only
            // after 150 ms without a command: a client polling status every 100 ms would
            // otherwise starve it, and new target windows would stay on the user's display.
            let mut next_sweep = Instant::now() + Duration::from_millis(150);
            loop {
                let command =
                    receiver.recv_timeout(next_sweep.saturating_duration_since(Instant::now()));
                let swept = matches!(command, Err(std::sync::mpsc::RecvTimeoutError::Timeout));
                let stop = objc2::rc::autoreleasepool(|_| match command {
                    Ok(DesktopCommand::Read(options, own_status_item, control, reply)) => {
                        // The desktop owner is a separate thread; carry the passive request
                        // control into its scoped policy reads without weakening actions.
                        let result = policy_scope(&control, true, false, false).and_then(|_scope| {
                            owner.read_desktop(options, own_status_item, &control)
                        });
                        let _ = reply.send(result);
                        false
                    }
                    Ok(DesktopCommand::Action(options, control, reply)) => {
                        active.store(true, Ordering::Release);
                        let _ = reply.send(owner.act_desktop(options, &control));
                        false
                    }
                    Ok(DesktopCommand::Desk(options, control, reply)) => {
                        active.store(true, Ordering::Release);
                        let _ = reply.send(owner.handle_desk(options, &control));
                        false
                    }
                    Ok(DesktopCommand::ReleaseSession(session, reply)) => {
                        active.store(true, Ordering::Release);
                        owner.desk.owners.remove(&session);
                        let released = owner.release_desk(Some(&session), None, None);
                        owner.cleanup_desktop_menus(Some(&session), None, true);
                        let pending = owner
                            .pending_menus
                            .iter()
                            .any(|(owner, _)| owner == &session);
                        let failed = pending
                            || released
                                .iter()
                                .any(|row| row["restored"] == false && row["terminal"] != true);
                        let result = if failed {
                            Err(EngineError::AccessibilityActionOutcomeUnknown(
                                "agent_desk_restore_unconfirmed".into(),
                            ))
                        } else {
                            Ok(json!({"released":released}))
                        };
                        let _ = reply.send(result);
                        owner.menu_lists.retain(|_, list| list.session != session);
                        false
                    }
                    Ok(DesktopCommand::Cleanup(reply)) => {
                        active.store(true, Ordering::Release);
                        owner.desk.owners.clear();
                        let released = owner.release_desk(None, None, None);
                        owner.desk.display = None;
                        owner.menu_lists.clear();
                        owner.cleanup_desktop_menus(None, None, true);
                        active.store(owner.has_active(), Ordering::Release);
                        let result = if owner.has_active() {
                            Err(EngineError::AccessibilityActionOutcomeUnknown(
                                "agent_desk_restore_unconfirmed".into(),
                            ))
                        } else {
                            Ok(json!({"released":released}))
                        };
                        let _ = reply.send(result);
                        false
                    }
                    Ok(DesktopCommand::StopTarget(key)) => {
                        active.store(true, Ordering::Release);
                        owner.stop_desktop(key.as_deref());
                        false
                    }
                    Ok(DesktopCommand::Shutdown)
                    | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => true,
                    Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                        owner.cleanup_desktop_menus(None, None, false);
                        owner.sweep_desk();
                        false
                    }
                });
                if swept {
                    next_sweep = Instant::now() + Duration::from_millis(150);
                }
                owner.desk.release_journal_if_idle();
                active.store(owner.has_active(), Ordering::Release);
                if stop {
                    break;
                }
            }
            objc2::rc::autoreleasepool(|_| {
                owner.desk.owners.clear();
                owner.release_desk(None, None, None);
                owner.desk.display = None;
            });
        });
}

struct DesktopOwner {
    operator: std::sync::Arc<super::operator::OperatorState>,
    interventions: std::sync::Arc<super::intervention::InterventionMonitor>,
    focus: std::sync::Arc<super::focus::FocusGuard>,
    foreground: std::sync::Arc<super::foreground_policy::ForegroundPolicy>,
    menu_lists: HashMap<String, DesktopMenuList>,
    pending_menus: Vec<(String, DesktopMenuRef)>,
    desk: NativeAgentDesk,
}
impl DesktopOwner {
    fn new(
        operator: std::sync::Arc<super::operator::OperatorState>,
        interventions: std::sync::Arc<super::intervention::InterventionMonitor>,
        focus: std::sync::Arc<super::focus::FocusGuard>,
        foreground: std::sync::Arc<super::foreground_policy::ForegroundPolicy>,
    ) -> Self {
        Self {
            operator,
            interventions,
            focus,
            foreground,
            menu_lists: HashMap::new(),
            pending_menus: Vec::new(),
            desk: NativeAgentDesk::default(),
        }
    }
    fn has_active(&self) -> bool {
        self.desk.has_active() || !self.pending_menus.is_empty()
    }
    fn allowed(
        &self,
        control: &RequestControl,
        app: Option<&RunningApplication>,
    ) -> Result<(), EngineError> {
        control.check_before_dispatch()?;
        if let Some(app) = app {
            ensure_target_allowed(app)?;
        }
        let key = app.map(desktop_target_key);
        self.operator
            .require_allowed(control.session_id(), key.as_deref())
    }
    fn read_desktop(
        &mut self,
        options: DesktopReadOptions,
        own_status_item: Option<DesktopValue>,
        control: &RequestControl,
    ) -> Result<DesktopValue, EngineError> {
        self.allowed(control, None)?;
        match options {
            DesktopReadOptions::Topology { limit } => {
                self.read_desktop_topology(limit, &[], control)
            }
            DesktopReadOptions::Placement { agent_pids, limit } => {
                self.read_desktop_topology(limit, &agent_pids, control)
            }
            DesktopReadOptions::MenuExtras {
                target,
                include_menus,
                limit,
            } => self.list_desktop_menus(
                target.as_ref(),
                include_menus,
                limit.clamp(1, 500),
                own_status_item,
                control,
            ),
            DesktopReadOptions::Notifications { limit } => {
                desktop_notifications(limit.clamp(1, 50), control)
            }
            DesktopReadOptions::Dock => desktop_dock(control),
        }
    }
    fn read_desktop_topology(
        &self,
        limit: usize,
        additional_agent_pids: &[i32],
        control: &RequestControl,
    ) -> Result<DesktopValue, EngineError> {
        let mut agent_pids = self
            .focus
            .overview()
            .targets
            .into_iter()
            .filter(|target| {
                target
                    .sessions
                    .iter()
                    .any(|session| session == control.session_id())
            })
            .map(|target| target.pid)
            .collect::<HashSet<_>>();
        agent_pids.extend(additional_agent_pids.iter().copied());
        desktop_topology(
            limit.clamp(1, 2000),
            self.desk.display_id(),
            &agent_pids,
            control,
        )
    }
    fn stop_desktop(&mut self, key: Option<&str>) {
        self.cleanup_desktop_menus(None, key, true);
        if let Some(key) = key {
            let pids = self
                .desk
                .targets
                .iter()
                .filter(|(_, target)| desktop_target_key(&target.identity.app) == key)
                .map(|(pid, _)| *pid)
                .collect::<Vec<_>>();
            for pid in pids {
                self.release_desk(None, Some(pid), None);
            }
            self.menu_lists.retain(|_, list| {
                !list
                    .items
                    .iter()
                    .any(|item| desktop_target_key(&item.app) == key)
            });
        } else {
            self.desk.owners.clear();
            self.release_desk(None, None, None);
            self.desk.display = None;
            self.menu_lists.clear();
        }
    }
}
fn desktop_target_key(app: &RunningApplication) -> String {
    target_key(app).unwrap_or_else(|| format!("pid:{}", app.pid))
}
fn desktop_error(code: &str) -> EngineError {
    EngineError::Remote {
        code: code.to_string(),
        message: format!("Desktop operation refused: {}", code.replace('_', " ")),
        outcome: super::Outcome::Refused,
    }
}

fn desktop_process_identity(
    app: &RunningApplication,
) -> Result<super::system::AppIdentity, EngineError> {
    ensure_target_allowed(app)?;
    let process = system_native_application(app.pid).ok_or(EngineError::ApplicationNotFound)?;
    ensure_retained_target_allowed(app, &process)?;
    let date: Option<objc2::rc::Retained<objc2::runtime::AnyObject>> =
        unsafe { objc2::msg_send![&*process, launchDate] };
    // launchDate is nil for processes not started through LaunchServices: Finder, Dock, Control
    // Center and other login agents. Their kernel birth time identifies the same process.
    let launched_at: f64 = match date {
        Some(date) => unsafe { objc2::msg_send![&*date, timeIntervalSince1970] },
        None => input_process_started(app.pid)? as f64 / 1_000_000.0,
    };
    if !launched_at.is_finite() || launched_at <= 0.0 {
        return Err(EngineError::ElementIdentityUnavailable);
    }
    Ok(super::system::AppIdentity {
        app: app.clone(),
        launched_at,
        executable: executable_path(app.pid).ok_or(EngineError::ElementIdentityUnavailable)?,
    })
}
fn desktop_same_process(expected: &super::system::AppIdentity) -> Result<(), EngineError> {
    let process =
        system_native_application(expected.app.pid).ok_or(EngineError::ApplicationNotFound)?;
    let live = application(&process).ok_or(EngineError::ApplicationNotFound)?;
    let current = desktop_process_identity(&live)?;
    if current.app.bundle_id != expected.app.bundle_id
        || current.executable != expected.executable
        || current.launched_at != expected.launched_at
    {
        return Err(EngineError::ElementChanged);
    }
    Ok(())
}
