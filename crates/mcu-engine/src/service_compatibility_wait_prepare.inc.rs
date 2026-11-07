static ACTIVE_COMPATIBILITY_WAITS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
static ACTIVE_WAIT_FILE_SOURCES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
/// Per-session live counts and lifetime outcomes, as `macos_feedback.waits` publishes them.
struct WaitLedger {
    sessions: std::collections::BTreeMap<String, usize>,
    started: u64,
    matched: u64,
    timed_out: u64,
    cancelled: u64,
    failed: u64,
}
static WAIT_LEDGER: std::sync::Mutex<WaitLedger> = std::sync::Mutex::new(WaitLedger {
    sessions: std::collections::BTreeMap::new(),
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
struct WaitActivity {
    session: String,
    file_sources: usize,
    outcome: Option<WaitOutcome>,
}
impl WaitActivity {
    fn enter(session: &str, file_sources: usize) -> Self {
        {
            let mut ledger = wait_ledger();
            ledger.started += 1;
            *ledger.sessions.entry(session.to_owned()).or_default() += 1;
        }
        ACTIVE_COMPATIBILITY_WAITS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        ACTIVE_WAIT_FILE_SOURCES.fetch_add(file_sources, std::sync::atomic::Ordering::AcqRel);
        Self {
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

pub(crate) struct CompatibilityWaitSeed {
    activity: WaitActivity,
    app: Option<RunningApplication>,
    intervention: Option<InterventionStatus>,
    states: Vec<CompatibilityWaitState>,
    observer: Option<native::NativeWaitObserver>,
}

impl LocalEngine {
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
        for (condition, state) in options.conditions.iter().zip(&mut states) {
            self.evaluate_compatibility_wait(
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
            )? {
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
                    Err(error) => return Err(error),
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
