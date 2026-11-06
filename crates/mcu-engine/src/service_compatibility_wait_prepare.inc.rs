static ACTIVE_COMPATIBILITY_WAITS: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
static ACTIVE_WAIT_FILE_SOURCES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
struct WaitActivity {
    file_sources: usize,
}
impl WaitActivity {
    fn enter(file_sources: usize) -> Self {
        ACTIVE_COMPATIBILITY_WAITS.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        ACTIVE_WAIT_FILE_SOURCES.fetch_add(file_sources, std::sync::atomic::Ordering::AcqRel);
        Self { file_sources }
    }
}
impl Drop for WaitActivity {
    fn drop(&mut self) {
        ACTIVE_COMPATIBILITY_WAITS.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        ACTIVE_WAIT_FILE_SOURCES.fetch_sub(self.file_sources, std::sync::atomic::Ordering::AcqRel);
    }
}
fn active_compatibility_waits() -> usize {
    ACTIVE_COMPATIBILITY_WAITS.load(std::sync::atomic::Ordering::Acquire)
}
fn active_wait_file_sources() -> usize {
    ACTIVE_WAIT_FILE_SOURCES.load(std::sync::atomic::Ordering::Acquire)
}

pub(crate) struct CompatibilityWaitSeed {
    _activity: WaitActivity,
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
            _activity: WaitActivity::enter(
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
