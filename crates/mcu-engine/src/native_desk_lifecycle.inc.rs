#[derive(Default)]
struct NativeAgentDesk {
    display: Option<NativeVirtualDisplay>,
    owners: HashSet<String>,
    targets: HashMap<i32, NativeDeskTarget>,
    journal_lock: Option<std::fs::File>,
    journal_dirty: bool,
    events: std::collections::VecDeque<DesktopValue>,
    last_recovery: Option<DesktopValue>,
    recovery_pending: Vec<DeskJournalEntry>,
    last_creation_error: Option<String>,
    placement: DesktopValue,
    slots: u32,
    /// The hardware pointer was inside the desk at the last sweep (report entries only once).
    pointer_on_desk: bool,
}
struct NativeDeskTarget {
    identity: super::system::AppIdentity,
    sessions: HashSet<String>,
    windows: Vec<NativeDeskWindow>,
    ignored: HashSet<u32>,
    /// New windows the sweep refused as not movable, by first refusal: one shown a moment ago may
    /// not be settable or matched to its window-server row yet, so it is read again for 2 s.
    unsettled: HashMap<u32, Instant>,
    observer: Option<NativeDeskObserver>,
    intervention: InterventionStatus,
    _focus: super::focus::FocusActionGuard,
}
struct NativeDeskWindow {
    element: AXUIElement,
    id: u32,
    original: WindowBounds,
    placed: WindowBounds,
    owners: HashSet<String>,
    created: Instant,
    reapplied: bool,
}
impl NativeAgentDesk {
    /// Nothing placed, pending or unsaved, so a release would send nothing and find no journal
    /// entry to clear. The journal file lock alone does not count.
    fn has_nothing_to_release(&self) -> bool {
        self.display.is_none()
            && self.targets.is_empty()
            && !self.journal_dirty
            && self.recovery_pending.is_empty()
    }
    /// The journal lock marks the one engine that owns desk state. An engine with no desk, no
    /// placed window, no pending recovery and nothing unsaved has no journal entry to protect, so
    /// it gives the lock up: otherwise any idle engine left running blocks every other engine's
    /// `enable` with `agent_desk_owned_by_another_engine`. The kernel also drops it on exit.
    fn release_journal_if_idle(&mut self) {
        if self.journal_lock.is_some() && self.owners.is_empty() && self.has_nothing_to_release() {
            self.journal_lock = None;
        }
    }
    fn has_active(&self) -> bool {
        self.journal_dirty
            || self.display.is_some()
            || !self.owners.is_empty()
            || !self.recovery_pending.is_empty()
            || self
                .targets
                .values()
                .any(|target| !target.windows.is_empty() || !target.sessions.is_empty())
    }
    fn display_id(&self) -> Option<u32> {
        self.display.as_ref().map(|display| display.id)
    }
    fn event(&mut self, value: DesktopValue) {
        if self.events.len() >= 100 {
            self.events.pop_front();
        }
        self.events.push_back(value);
    }
    fn status(&self) -> DesktopValue {
        let targets=self.targets.values().map(|target|json!({"pid":target.identity.app.pid,"bundleId":target.identity.app.bundle_id,"sessions":target.sessions,"observer":target.observer.is_some(),"windows":target.windows.iter().map(|window|json!({"windowId":window.id,"original":desktop_rect(window.original),"frame":desktop_rect(window.placed),"sessions":window.owners})).collect::<Vec<_>>()})).collect::<Vec<_>>();
        json!({"enabled":self.display.is_some(),"capability":desk_capability(),"virtualDisplaysOnline":online_agent_desks(),"journalPath":desk_journal_path(),"display":self.display_id().map(desktop_display_json),"targets":targets,"remainingSessions":self.owners.len(),"journal":{"path":desk_journal_path(),"locked":self.journal_lock.is_some(),"dirty":self.journal_dirty},"lastRecovery":self.last_recovery,"lastCreationError":self.last_creation_error,"placement":self.placement,"agentDeskEvents":self.events})
    }
}
impl DesktopOwner {
    fn handle_desk(
        &mut self,
        options: AgentDeskOptions,
        control: &RequestControl,
    ) -> Result<DesktopValue, EngineError> {
        if matches!(options.action, AgentDeskAction::Status) {
            return Ok(self.desk.status());
        }
        if options.force && !matches!(options.action, AgentDeskAction::Disable) {
            return Err(desktop_error("force_requires_disable"));
        }
        self.allowed(control, None)?;
        desktop_require_ax()?;
        if matches!(options.action, AgentDeskAction::Enable) && self.desk.display.is_none() {
            if !self.desk.targets.is_empty() {
                self.desk.owners.clear();
                self.release_desk(None, None, None);
            }
            self.recover_desk();
        }
        match options.action {
            AgentDeskAction::Status => Ok(self.desk.status()),
            AgentDeskAction::Enable => {
                let _lock = super::action_lock::ActionLock::acquire_controlled(control)?;
                self.enable_desk(&options, control)
            }
            AgentDeskAction::Move => {
                let _lock = super::action_lock::ActionLock::acquire_controlled(control)?;
                self.move_to_desk(&options, control)
            }
            // Only start_app sends this, and it already holds the input lock for the whole launch.
            AgentDeskAction::AdoptLaunched => self.move_to_desk(&options, control),
            AgentDeskAction::Release | AgentDeskAction::Disable => {
                let pid = options
                    .target
                    .as_ref()
                    .map(resolve_target)
                    .transpose()?
                    .map(|app| app.pid);
                let session = (!options.force).then(|| control.session_id());
                if matches!(options.action, AgentDeskAction::Disable) {
                    if options.force {
                        self.desk.owners.clear();
                    } else {
                        self.desk.owners.remove(control.session_id());
                    }
                }
                let removing_display = self.desk.display_id();
                let released = self.release_desk(session, pid, options.window_id);
                let mut destroyed = false;
                if matches!(options.action, AgentDeskAction::Disable) {
                    if options.force {
                        self.desk.owners.clear();
                    } else {
                        self.desk.owners.remove(control.session_id());
                    }
                    if self.desk.owners.is_empty()
                        && self
                            .desk
                            .targets
                            .values()
                            .all(|target| target.sessions.is_empty())
                    {
                        self.desk.display = None;
                        destroyed = true;
                        wait_for_desk_offline();
                        if let Some(sample) = desk_creation_observation("after_offline", removing_display) {
                            self.desk.event(json!({"type":"desk_lifecycle_observation","observation":sample}));
                        }
                    }
                }
                let mut status = self.desk.status();
                status["released"] = json!(released);
                status["destroyed"] = json!(destroyed);
                Ok(status)
            }
        }
    }
    fn enable_desk(
        &mut self,
        options: &AgentDeskOptions,
        control: &RequestControl,
    ) -> Result<DesktopValue, EngineError> {
        self.acquire_desk_journal()?;
        if self.desk.display.is_some() {
            self.desk.owners.insert(control.session_id().into());
            let mut status = self.desk.status();
            status["created"] = json!(false);
            return Ok(status);
        }
        if self.desk.journal_dirty
            || self
                .desk
                .targets
                .values()
                .any(|target| !target.windows.is_empty())
            || !self.desk.recovery_pending.is_empty()
            || self
                .desk
                .last_recovery
                .as_ref()
                .is_some_and(|recovery| recovery["completed"] == false)
        {
            return Err(desktop_error("agent_desk_recovery_required"));
        }
        let width = options.width.unwrap_or(1920);
        let height = options.height.unwrap_or(1080);
        if !(640..=3840).contains(&width) || !(480..=2160).contains(&height) {
            return Err(desktop_error("agent_desk_invalid_dimensions"));
        }
        let before = desk_display_baseline(None)?;
        control.check_before_dispatch()?;
        let mut display = match NativeVirtualDisplay::create(
            width,
            height,
            options.hi_dpi.unwrap_or(false),
            &before,
            control,
        ) {
            Ok(display) => display,
            Err(error) => {
                self.desk.last_creation_error = Some(error.to_string());
                return Err(error);
            }
        };
        let online = Instant::now() + Duration::from_secs(3);
        while !CGDisplay::new(display.id).is_online() && Instant::now() < online {
            control.check_after_dispatch().map_err(|error| {
                EngineError::AccessibilityActionOutcomeUnknown(error.code().into())
            })?;
            std::thread::sleep(Duration::from_millis(25));
        }
        if !CGDisplay::new(display.id).is_online() {
            self.desk.last_creation_error = Some("agent_desk_not_online".into());
            return Err(EngineError::AccessibilityActionOutcomeUnknown(
                "agent_desk_not_online".into(),
            ));
        }
        if CGDisplay::new(display.id).is_in_mirror_set() {
            return Err(EngineError::AccessibilityActionOutcomeUnknown(
                "agent_desk_mirrored".into(),
            ));
        }
        let max_x = before
            .iter()
            .map(|display| display.bounds.origin.x + display.bounds.size.width)
            .fold(0.0, f64::max);
        let max_y = before
            .iter()
            .map(|display| display.bounds.origin.y + display.bounds.size.height)
            .fold(0.0, f64::max);
        // Settings must retain the already committed early placement. A late corrective
        // reconfiguration would repeat the known window-displacement path.
        desk_verify_display_baseline(&before, Some(display.id))
            .map_err(|error| EngineError::AccessibilityActionOutcomeUnknown(error.code().into()))?;
        let bounds = CGDisplay::new(display.id).bounds();
        if bounds.origin.x != max_x || bounds.origin.y != max_y {
            return Err(EngineError::Structured {
                code: "agent_desk_initial_placement_unconfirmed".into(),
                message: "Settings changed the early display placement. Inspect the desktop before another action.".into(),
                details: json!({"outcome":"unknown","creationObservations":display.creation_observations}),
            });
        }
        let modes: Vec<DesktopValue> = Vec::new();
        let moved = before.iter().filter_map(|original| {
            let current = CGDisplay::new(original.id).bounds();
            (desktop_cg_rect(current) != desktop_cg_rect(original.bounds)).then(|| json!({"displayId":original.id,"before":desktop_rect(desktop_cg_rect(original.bounds)),"after":desktop_rect(desktop_cg_rect(current))}))
        }).collect::<Vec<_>>();
        let contact = desk_contact(
            CGDisplay::new(display.id).bounds(),
            before.iter().map(|display| display.bounds),
        );
        self.desk.placement = json!({"contact":contact,"userDisplaysMoved":moved,"userModesRestored":modes,"sckListsDisplay":desk_sck_lists_display(display.id,control),"requested":{"width":width,"height":height,"hiDPI":options.hi_dpi.unwrap_or(false)},"actual":desktop_display_json(display.id)});
        if !display.creation_observations.is_empty() {
            self.desk.placement["creationObservations"] = json!(std::mem::take(&mut display.creation_observations));
        }
        self.desk.display = Some(display);
        self.desk.owners.insert(control.session_id().into());
        self.desk.last_creation_error = None;
        let mut status = self.desk.status();
        status["created"] = json!(true);
        Ok(status)
    }
    fn release_desk(
        &mut self,
        session: Option<&str>,
        pid: Option<i32>,
        window_id: Option<u32>,
    ) -> Vec<DesktopValue> {
        // Only this owner thread changes the desk, so the answer cannot go stale. Session close and
        // Pause reach here even when no Agent Desk was used; holding the cross-process input lock
        // through a journal fsync would refuse other sessions with action_busy.
        if self.desk.has_nothing_to_release() {
            return Vec::new();
        }
        let cleanup_control = RequestControl::with_timeout(Duration::from_secs(5))
            .with_input_wait(Duration::from_secs(4));
        let Ok(_lock) = super::action_lock::ActionLock::acquire_controlled(&cleanup_control) else {
            return vec![json!({"restored":false,"code":"cleanup_action_lock_unavailable"})];
        };
        let desk_id = self.desk.display_id();
        let mut results = Vec::new();
        let pids = self.desk.targets.keys().copied().collect::<Vec<_>>();
        for target_pid in pids {
            if pid.is_some_and(|pid| pid != target_pid) {
                continue;
            }
            let Some(target) = self.desk.targets.get_mut(&target_pid) else {
                continue;
            };
            if let Some(session) = session {
                if window_id.is_none() {
                    target.sessions.remove(session);
                }
            } else if window_id.is_none() {
                target.sessions.clear();
            }
            let identity_result = desktop_same_process(&target.identity);
            let same = identity_result.is_ok();
            let departed = matches!(&identity_result, Err(EngineError::ElementChanged))
                || process_terminated(target_pid);
            target.windows.retain_mut(|window|{
                if window_id.is_some_and(|id|id!=window.id){return true;}
                if let Some(session)=session{if !window.owners.remove(session){return true;}}else{window.owners.clear();}
                if !window.owners.is_empty(){return true;}
                if !same{results.push(json!({"windowId":window.id,"restored":false,"code":"process_identity_unavailable_or_changed","terminal":departed}));return !departed;}
                let destination=desk_restore_destination(window.original,desk_id);
                let restored=desk_apply_frame(&window.element,destination).is_ok_and(|frame|system_bounds_equal(frame,destination));
                results.push(json!({"windowId":window.id,"restored":restored,"original":desktop_rect(destination)}));
                if restored{target.ignored.insert(window.id);}
                !restored
            });
        }
        self.desk
            .targets
            .retain(|_, target| !target.sessions.is_empty() || !target.windows.is_empty());
        if self.write_desk_journal().is_err() {
            results.push(json!({"restored":false,"code":"agent_desk_journal_persist_failed"}));
        }
        if self.desk.owners.is_empty()
            && self
                .desk
                .targets
                .values()
                .all(|target| target.sessions.is_empty())
            && let Some(id) = self.desk.display_id()
        {
            if let Some(sample) = desk_creation_observation("before_destroy", Some(id)) {
                self.desk.event(json!({"type":"desk_lifecycle_observation","observation":sample}));
            }
            self.desk.display = None;
            if let Some(sample) = desk_creation_observation("after_destroy", Some(id)) {
                self.desk.event(json!({"type":"desk_lifecycle_observation","observation":sample}));
            }
        }
        results
    }
}
/// Agent Desk displays the system still lists, including one left behind by a crashed owner.
fn online_agent_desks() -> Vec<u32> {
    unsafe extern "C" {
        fn CGGetOnlineDisplayList(max: u32, ids: *mut u32, count: *mut u32) -> i32;
    }
    let mut ids = [0u32; 32];
    let mut count = 0u32;
    let status = unsafe { CGGetOnlineDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if status != 0 {
        return Vec::new();
    }
    ids.iter()
        .take(count as usize)
        .copied()
        .filter(|id| {
            let display = core_graphics::display::CGDisplay::new(*id);
            display.vendor_number() == 0x1D5E && display.model_number() == 0xA6D5
        })
        .collect()
}
/// How the desk touches the user's displays, which decides how the pointer can reach it.
fn desk_contact(
    desk: core_graphics::geometry::CGRect,
    users: impl Iterator<Item = core_graphics::geometry::CGRect>,
) -> DesktopValue {
    let box_of = |r: core_graphics::geometry::CGRect| {
        (r.origin.x, r.origin.y, r.origin.x + r.size.width, r.origin.y + r.size.height)
    };
    let corners = |(x0, y0, x1, y1): (f64, f64, f64, f64)| [(x0, y0), (x1, y0), (x0, y1), (x1, y1)];
    let desk = box_of(desk);
    let (mut edge, mut touching) = (0f64, 0usize);
    for user in users.map(box_of) {
        if desk.0 == user.2 || desk.2 == user.0 {
            edge += (desk.3.min(user.3) - desk.1.max(user.1)).max(0.);
        }
        if desk.1 == user.3 || desk.3 == user.1 {
            edge += (desk.2.min(user.2) - desk.0.max(user.0)).max(0.);
        }
        touching += corners(user).iter().filter(|c| corners(desk).contains(c)).count();
    }
    let kind = if edge > 0. {
        "edge"
    } else if touching > 0 {
        "corner"
    } else {
        "detached"
    };
    json!({"kind":kind,"sharedEdgePoints":edge,"touchingCorners":touching})
}
/// The system drops a released virtual display shortly after; report the real state, not the request.
fn wait_for_desk_offline() {
    let started = std::time::Instant::now();
    while !online_agent_desks().is_empty() && started.elapsed() < std::time::Duration::from_secs(3) {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}
