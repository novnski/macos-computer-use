static ACTIVE_COMPATIBILITY_WAITS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
static ACTIVE_WAIT_FILE_SOURCES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
/// Per-session live counts and lifetime outcomes, as `macos_feedback.waits` publishes them.
struct WaitLedger {
    sessions: std::collections::BTreeMap<String, usize>,
    /// Live waits by id: session, target key and the flag that cancels them.
    live: std::collections::BTreeMap<u64, (String, Option<String>, WaitCancel)>,
    next_id: u64,
    started: u64,
    matched: u64,
    timed_out: u64,
    cancelled: u64,
    failed: u64,
}
static WAIT_LEDGER: std::sync::Mutex<WaitLedger> = std::sync::Mutex::new(WaitLedger {
    sessions: std::collections::BTreeMap::new(),
    live: std::collections::BTreeMap::new(),
    next_id: 0,
    started: 0,
    matched: 0,
    timed_out: 0,
    cancelled: 0,
    failed: 0,
});
fn wait_ledger() -> std::sync::MutexGuard<'static, WaitLedger> {
    WAIT_LEDGER
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
#[derive(Clone, Copy)]
enum WaitOutcome {
    Matched,
    TimedOut,
    Cancelled,
    Failed,
}
impl WaitOutcome {
    fn of(result: &Result<CompatibilityWaitResult, EngineError>) -> Self {
        match result {
            Ok(result) if result.matched => Self::Matched,
            Ok(_) | Err(EngineError::TimeoutBeforeDispatch | EngineError::TimeoutAfterDispatch) => {
                Self::TimedOut
            }
            Err(EngineError::Structured { code, .. }) if code == "wait_cancelled" => {
                Self::Cancelled
            }
            Err(
                EngineError::CancelledBeforeDispatch
                | EngineError::CancelledAfterDispatch
                | EngineError::OperatorPaused
                | EngineError::AppStoppedByUser,
            ) => Self::Cancelled,
            Err(_) => Self::Failed,
        }
    }
}
/// Why a live wait was ended from outside its request: the turn ended, or the operator paused or
/// stopped computer use. The wait's loop checks it between reads.
#[derive(Clone, Default)]
struct WaitCancel(std::sync::Arc<std::sync::atomic::AtomicU8>);
const WAIT_TURN_ENDED: u8 = 1;
const WAIT_OPERATOR_PAUSED: u8 = 2;
const WAIT_APP_STOPPED: u8 = 3;
impl WaitCancel {
    fn set(&self, reason: u8) {
        let _ = self.0.compare_exchange(
            0,
            reason,
            std::sync::atomic::Ordering::AcqRel,
            std::sync::atomic::Ordering::Acquire,
        );
    }
    fn check(&self) -> Result<(), EngineError> {
        match self.0.load(std::sync::atomic::Ordering::Acquire) {
            WAIT_TURN_ENDED => Err(EngineError::Structured {
                code: "wait_cancelled".into(),
                message: "wait_cancelled: the turn ended; the wait's observers were removed and nothing was changed".into(),
                details: serde_json::json!({"outcome":"refused","replay":false}),
            }),
            WAIT_OPERATOR_PAUSED => Err(EngineError::OperatorPaused),
            WAIT_APP_STOPPED => Err(EngineError::AppStoppedByUser),
            _ => Ok(()),
        }
    }
}
/// Ends live waits: those of one session (turn ended), on one target (per-app Stop), or all.
pub(crate) fn cancel_compatibility_waits(session: Option<&str>, target_key: Option<&str>, reason: u8) {
    for (owner, key, cancel) in wait_ledger().live.values() {
        if session.is_none_or(|session| session == owner)
            && target_key.is_none_or(|target| key.as_deref() == Some(target))
        {
            cancel.set(reason);
        }
    }
}
pub(crate) fn end_turn_compatibility_waits(session: &str) {
    cancel_compatibility_waits(Some(session), None, WAIT_TURN_ENDED);
}
pub(crate) fn operator_compatibility_waits(command: &OperatorCommand) {
    match command {
        OperatorCommand::Pause => cancel_compatibility_waits(None, None, WAIT_OPERATOR_PAUSED),
        OperatorCommand::StopAll => cancel_compatibility_waits(None, None, WAIT_APP_STOPPED),
        OperatorCommand::StopTarget { key, .. } => {
            cancel_compatibility_waits(None, Some(key), WAIT_APP_STOPPED);
        }
        _ => {}
    }
}
struct WaitActivity {
    id: u64,
    cancel: WaitCancel,
    session: String,
    file_sources: usize,
    outcome: Option<WaitOutcome>,
}
impl WaitActivity {
    fn enter(session: &str, target_key: Option<String>, file_sources: usize) -> Self {
        let cancel = WaitCancel::default();
        let id = {
            let mut ledger = wait_ledger();
            ledger.started += 1;
            *ledger.sessions.entry(session.to_owned()).or_default() += 1;
            ledger.next_id += 1;
            let id = ledger.next_id;
            ledger
                .live
                .insert(id, (session.to_owned(), target_key, cancel.clone()));
            id
        };
        ACTIVE_COMPATIBILITY_WAITS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        ACTIVE_WAIT_FILE_SOURCES.fetch_add(file_sources, std::sync::atomic::Ordering::AcqRel);
        Self {
            id,
            cancel,
            session: session.to_owned(),
            file_sources,
            outcome: None,
        }
    }
}
impl Drop for WaitActivity {
    /// Outcome first, so a reader that sees the wait gone also sees it counted. A prepared wait
    /// dropped without finishing counts as failed.
    fn drop(&mut self) {
        {
            let mut ledger = wait_ledger();
            ledger.live.remove(&self.id);
            match self.outcome.unwrap_or(WaitOutcome::Failed) {
                WaitOutcome::Matched => ledger.matched += 1,
                WaitOutcome::TimedOut => ledger.timed_out += 1,
                WaitOutcome::Cancelled => ledger.cancelled += 1,
                WaitOutcome::Failed => ledger.failed += 1,
            }
            if let Some(count) = ledger.sessions.get_mut(&self.session) {
                *count -= 1;
                if *count == 0 {
                    ledger.sessions.remove(&self.session);
                }
            }
        }
        ACTIVE_COMPATIBILITY_WAITS.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        ACTIVE_WAIT_FILE_SOURCES.fetch_sub(self.file_sources, std::sync::atomic::Ordering::AcqRel);
    }
}
fn session_active_compatibility_waits(session: &str) -> usize {
    wait_ledger().sessions.get(session).copied().unwrap_or(0)
}
fn compatibility_wait_totals() -> serde_json::Value {
    let ledger = wait_ledger();
    serde_json::json!({
        "started": ledger.started,
        "matched": ledger.matched,
        "timedOut": ledger.timed_out,
        "cancelled": ledger.cancelled,
        "failed": ledger.failed,
    })
}
fn active_compatibility_waits() -> usize {
    ACTIVE_COMPATIBILITY_WAITS.load(std::sync::atomic::Ordering::Acquire)
}
fn active_wait_file_sources() -> usize {
    ACTIVE_WAIT_FILE_SOURCES.load(std::sync::atomic::Ordering::Acquire)
}

/// The wait reuses the post-action reader, which reports an operator Stop or Pause seen during
/// a read as an interrupted follow-up ("after dispatch"). A wait sends nothing, so it ends with
/// its documented app_stopped_by_user or operator_paused instead.
fn wait_read_interruption(error: EngineError) -> EngineError {
    match &error {
        EngineError::SuccessorInterrupted(reason) if reason == "app_stopped_by_user" => {
            EngineError::AppStoppedByUser
        }
        EngineError::SuccessorInterrupted(reason) if reason == "operator_paused" => {
            EngineError::OperatorPaused
        }
        _ => error,
    }
}

pub(crate) struct CompatibilityWaitSeed {
    activity: WaitActivity,
    app: Option<RunningApplication>,
    intervention: Option<InterventionStatus>,
    states: Vec<CompatibilityWaitState>,
    observer: Option<native::NativeWaitObserver>,
}

impl LocalEngine {
    fn launch_wait_surface_baseline(
        &self,
        observation: &Observation,
        control: &RequestControl,
    ) -> Option<HashSet<String>> {
        let baseline = self.take_launch_wait(control.session_id(), &observation.app)?;
        native::validate_late_app_identity(&baseline.identity).ok()?;
        if baseline.fresh {
            return Some(HashSet::new());
        }

        // Reopen can expose a window that existed before launch. Only an exact native window
        // ID can establish that a currently observed AX surface was absent from that baseline.
        let (system, _, _) = native::system_read(
            &SystemReadOptions::App {
                target: AppTarget::Pid {
                    pid: observation.app.pid,
                },
            },
            control,
        )
        .ok()?;
        if system.truncated {
            return None;
        }
        native::validate_late_app_identity(&baseline.identity).ok()?;
        let window_ids = system
            .windows
            .iter()
            .filter(|row| row.actionable && row.match_strategy == "window_id")
            .filter_map(|row| row.window_id.map(|id| (row.id.as_str(), id)))
            .collect::<HashMap<_, _>>();
        Some(
            observation
                .elements
                .iter()
                .filter(|row| wait_surface_type(row).is_some())
                .filter(|row| {
                    window_ids
                        .get(row.id.as_str())
                        .is_none_or(|id| baseline.window_ids.contains(id))
                })
                .map(|row| row.id.clone())
                .collect(),
        )
    }

    pub(crate) fn prepare_compatibility_wait(
        &self,
        options: &CompatibilityWaitOptions,
        control: &RequestControl,
    ) -> Result<CompatibilityWaitSeed, EngineError> {
        validate_compatibility_wait(options)?;
        control.check_before_dispatch()?;
        self.operator.require_allowed(control.session_id(), None)?;
        let app = options
            .target
            .as_ref()
            .map(native::resolve_target)
            .transpose()?;
        if let Some(app) = &app {
            self.require_operator(control, app)?;
            self.focus_guard.note_read_target(control.session_id(),app);
            native::warm_input_policy(app,control)?;
        }
        let intervention = app.as_ref().map(|app| {
            self.interventions
                .finish(self.interventions.begin(app.pid), true)
        });
        let mut states = (0..options.conditions.len())
            .map(|_| CompatibilityWaitState::default())
            .collect::<Vec<_>>();
        let mut events =
            serde_json::json!({"axReads":0,"captures":0,"fileChecks":0,"applicationReads":0});
        let (observation, ax_timed_out) = self.compatibility_wait_read(
            options,
            app.as_ref(),
            intervention.as_ref(),
            control,
            &mut events,
        )?;
        let launch_baseline = if options.conditions.iter().any(|condition| {
            matches!(condition, CompatibilityWaitCondition::Window { event, .. } if event == "created")
        }) {
            observation.as_ref().and_then(|observation| self.launch_wait_surface_baseline(observation, control))
        } else {
            None
        };
        for (index, (condition, state)) in options.conditions.iter().zip(&mut states).enumerate() {
            if let Some(ids) = &launch_baseline
                && matches!(condition, CompatibilityWaitCondition::Window { event, .. } if event == "created")
            {
                state.baseline = true;
                state.since_start = true;
                state.ids.clone_from(ids);
            }
            self.evaluate_compatibility_wait(
                index,
                condition,
                state,
                observation.as_ref(),
                app.as_ref(),
                ax_timed_out,
                control,
                &mut events,
            )?;
        }
        if options.conditions.iter().any(|condition| match condition {
            CompatibilityWaitCondition::Window { .. }
            | CompatibilityWaitCondition::FocusChanged { .. } => true,
            CompatibilityWaitCondition::Element { state, .. } => state == "valueChanged",
            _ => false,
        }) && states.iter().any(|state| !state.baseline)
        {
            return Err(EngineError::AccessibilityRead(
                "wait_baseline_unavailable".into(),
            ));
        }
        let needs_events = options.conditions.iter().any(|condition| {
            !matches!(
                condition,
                CompatibilityWaitCondition::File { .. }
                    | CompatibilityWaitCondition::VisualSettle { .. }
            )
        });
        let observer = if needs_events {
            Some(native::wait_observer(
                app.as_ref(),
                observation
                    .as_ref()
                    .map_or(&[], |observation| observation.elements.as_slice()),
                &options.conditions,
                control,
            )?)
        } else {
            None
        };
        Ok(CompatibilityWaitSeed {
            activity: WaitActivity::enter(
                control.session_id(),
                app.as_ref().and_then(native::target_key),
                options
                    .conditions
                    .iter()
                    .filter(|condition| matches!(condition, CompatibilityWaitCondition::File { .. }))
                    .count(),
            ),
            app,
            intervention,
            states,
            observer,
        })
    }

    fn compatibility_wait_read(
        &self,
        options: &CompatibilityWaitOptions,
        app: Option<&RunningApplication>,
        intervention: Option<&InterventionStatus>,
        control: &RequestControl,
        events: &mut serde_json::Value,
    ) -> Result<(Option<Observation>, bool), EngineError> {
        let needs_ax = options.conditions.iter().any(|condition| match condition {
            CompatibilityWaitCondition::Element { .. }
            | CompatibilityWaitCondition::Window { .. }
            | CompatibilityWaitCondition::FocusChanged { .. } => true,
            CompatibilityWaitCondition::App { event, .. } => event == "notResponding",
            _ => false,
        });
        let mut observation = None;
        let mut ax_timed_out = false;
        if needs_ax && let (Some(app), Some(intervention)) = (app, intervention) {
            let threshold = options
                .conditions
                .iter()
                .filter_map(|condition| match condition {
                    CompatibilityWaitCondition::App {
                        event,
                        threshold_ms,
                        ..
                    } if event == "notResponding" => Some(threshold_ms.unwrap_or(2000)),
                    _ => None,
                })
                .min()
                .unwrap_or(1300);
            let read_deadline = Instant::now() + Duration::from_millis(threshold);
            let read_options =
                ObserveOptions::bounded(AppTarget::Pid { pid: app.pid }, 2000, 32).passive_only();
            let prior = Arc::new(Vec::new());
            let wait = SuccessorWait {
                control,
                app,
                intervention,
                lease: None,
            };
            match self.bounded_successor_read(
                &read_options,
                self.observation_store().ttl,
                read_deadline,
                &prior,
                &wait,
            )
            .map_err(wait_read_interruption)?
            {
                PassiveSuccessorRead::Completed(value) => match *value {
                    Ok((value, complete))
                        if complete
                            && !value.truncated
                            && !value.truncated_by_time
                            && value.app_unresponsive.is_none() =>
                    {
                        observation = Some(value);
                    }
                    Ok(_) => {}
                    Err(EngineError::ApplicationNotFound) => {}
                    Err(error) => return Err(wait_read_interruption(error)),
                },
                PassiveSuccessorRead::Deadline => {
                    ax_timed_out = true;
                }
                PassiveSuccessorRead::Unavailable => {
                    return Err(EngineError::AccessibilityRead(
                        "wait_reader_unavailable".into(),
                    ));
                }
            }
            events["axReads"] = serde_json::json!(events["axReads"].as_u64().unwrap_or(0) + 1);
        }
        Ok((observation, ax_timed_out))
    }
}
