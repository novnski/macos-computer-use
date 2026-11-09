#[derive(Default)]
struct CompatibilityWaitState {
    baseline: bool,
    since_start: bool,
    ids: HashSet<String>,
    values: HashMap<String, Option<u64>>,
    focus: Option<String>,
    latched: bool,
    signature: Option<u64>,
    changed: Option<Instant>,
    /// What the last evaluation saw, as the result's per-condition `detail`.
    detail: serde_json::Value,
    holds: bool,
    matched_at: Option<Instant>,
    trigger: Option<String>,
    baseline_value: Option<String>,
    baseline_hash: Option<u64>,
    baseline_pids: Option<HashSet<i32>>,
    launched_pid: Option<i32>,
    surface: Option<serde_json::Value>,
    frames: u64,
    change_frames: u64,
}

impl CompatibilityWaitState {
    /// Level conditions start and stop holding with each evaluation; latching ones keep holding.
    fn update(&mut self, holds: bool, trigger: &str, now: Instant) {
        if holds && !self.holds {
            self.matched_at = Some(now);
            self.trigger = Some(trigger.to_owned());
        }
        if !holds {
            self.matched_at = None;
            self.trigger = None;
        }
        self.holds = holds;
    }

    fn json(&self, index: usize, condition: &CompatibilityWaitCondition, started: Instant) -> serde_json::Value {
        use CompatibilityWaitCondition as C;
        let (kind, field, value, selector) = match condition {
            C::Element { state, selector, .. } => ("element", "state", Some(state.as_str()), Some(selector)),
            C::Window { event, .. } => ("window", "event", Some(event.as_str()), None),
            C::FocusChanged { selector } => ("focusChanged", "event", None, selector.as_ref()),
            C::App { event, .. } => ("app", "event", Some(event.as_str()), None),
            C::VisualSettle { .. } => ("visualSettle", "event", None, None),
            C::File { state, .. } => ("file", "state", Some(state.as_str()), None),
        };
        let mut row = serde_json::json!({
            "index": index,
            "kind": kind,
            "holds": self.holds,
            "detail": if self.detail.is_null() { serde_json::json!({}) } else { self.detail.clone() },
            "latched": self.latched,
            "baselineAvailable": self.baseline,
        });
        if let Some(value) = value {
            row[field] = serde_json::json!(value);
        }
        if let Some(selector) = selector {
            let mut fields = serde_json::to_value(selector).unwrap_or_default();
            if let Some(object) = fields.as_object_mut() {
                object.retain(|_, value| !value.is_null());
            }
            row["match"] = fields;
        }
        if let Some(at) = self.matched_at {
            row["matchedAtMs"] = serde_json::json!(wait_millis(at.saturating_duration_since(started)));
        }
        if let Some(trigger) = &self.trigger {
            row["trigger"] = serde_json::json!(trigger);
        }
        row
    }
}

fn wait_epoch_ms(at: std::time::SystemTime) -> u64 {
    at.duration_since(std::time::UNIX_EPOCH)
        .map_or(0, wait_millis)
}

fn wait_hash(value: impl std::hash::Hash) -> u64 {
    use std::hash::Hasher;
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    value.hash(&mut hash);
    hash.finish()
}

fn compatibility_match(selector: &WaitMatch, row: &ObservedElement) -> bool {
    let matches = |expected: &Option<String>, actual: Option<&str>, exact: bool| {
        expected.as_ref().is_none_or(|expected| {
            actual.is_some_and(|actual| {
                if exact {
                    actual == expected
                } else {
                    actual.contains(expected)
                }
            })
        })
    };
    matches(&selector.role, row.role.as_deref(), true)
        && matches(&selector.subrole, row.subrole.as_deref(), true)
        && matches(
            &selector.title,
            row.title.as_deref().or(row.text.as_deref()),
            selector.exact,
        )
        && matches(
            &selector.identifier,
            row.identifier.as_deref(),
            selector.exact,
        )
        && matches(
            &selector.description,
            row.description.as_deref(),
            selector.exact,
        )
        && (selector.value.is_none()
            || !row.secure
                && if selector.exact {
                    selector.value.as_ref().is_some_and(|value| {
                        row.value_fingerprint
                            .map_or(row.value.as_ref() == Some(value), |hash| {
                                hash == wait_hash(value)
                            })
                    })
                } else {
                    matches(&selector.value, row.value.as_deref(), false)
                })
}

include!("service_compatibility_wait_validate.inc.rs");
include!("service_compatibility_wait_evaluate.inc.rs");
include!("service_compatibility_wait_events.inc.rs");
include!("service_compatibility_wait_prepare.inc.rs");

impl LocalEngine {
    pub(crate) fn compatibility_wait(
        &self,
        options: CompatibilityWaitOptions,
        control: &RequestControl,
    ) -> Result<CompatibilityWaitResult, EngineError> {
        let seed = self.prepare_compatibility_wait(&options, control)?;
        self.finish_compatibility_wait(options, seed, control)
    }

    pub(crate) fn finish_compatibility_wait(
        &self,
        options: CompatibilityWaitOptions,
        seed: CompatibilityWaitSeed,
        control: &RequestControl,
    ) -> Result<CompatibilityWaitResult, EngineError> {
        let CompatibilityWaitSeed {
            mut activity,
            app,
            intervention,
            states,
            observer,
        } = seed;
        let cancel = activity.cancel.clone();
        let result = self.run_compatibility_wait(
            options,
            app,
            intervention,
            states,
            observer,
            &cancel,
            control,
        );
        activity.outcome = Some(WaitOutcome::of(&result));
        result
    }

    #[allow(clippy::too_many_arguments)]
    fn run_compatibility_wait(
        &self,
        options: CompatibilityWaitOptions,
        app: Option<RunningApplication>,
        intervention: Option<InterventionStatus>,
        mut states: Vec<CompatibilityWaitState>,
        observer: Option<native::NativeWaitObserver>,
        cancel: &WaitCancel,
        control: &RequestControl,
    ) -> Result<CompatibilityWaitResult, EngineError> {
        validate_compatibility_wait(&options)?;
        let started = Instant::now();
        let started_at = std::time::SystemTime::now();
        let deadline = started + Duration::from_millis(options.timeout_ms);
        let mut checks = 0u64;
        let mut matched = Vec::new();
        let mut matched_at = None;
        let mut final_observation = None;
        let mut observation_error = None;
        let mut observation_skipped = None;
        let mut events =
            serde_json::json!({"axReads":0,"captures":0,"fileChecks":0,"applicationReads":0});
        let checkpoint = |control: &RequestControl| -> Result<(), EngineError> {
            cancel.check()?;
            control.check_before_dispatch()
        };
        let result = loop {
            checkpoint(control)?;
            self.operator.require_allowed(control.session_id(), None)?;
            if let Some(app) = &app {
                self.require_operator(control, app)?;
            }
            if let Some(intervention) = &intervention {
                self.interventions.validate(intervention)?;
            }
            let freshness_generation = self.structured.generation();
            // Drain notifications before the read: an event latched here is then evaluated
            // against a tree read after it, so the match detail and the returned observation
            // show the change that matched, never the value from before it.
            let mut trigger = if checks == 0 { "initial".to_owned() } else { "poll".to_owned() };
            if let Some(observer) = &observer {
                let mut workspace = false;
                let mut ax = None;
                for event in observer.drain()? {
                    let field = if event.app.is_some() {
                        workspace = true;
                        "workspaceNotifications"
                    } else {
                        ax = Some(event.notification.clone());
                        "axNotifications"
                    };
                    events[field] = serde_json::json!(events[field].as_u64().unwrap_or(0) + 1);
                    for (condition, state) in options.conditions.iter().zip(&mut states) {
                        latch_compatibility_wait_event(condition, state, &event, app.as_ref());
                    }
                }
                if checks > 0 {
                    if let Some(name) = ax {
                        trigger = format!("ax:{name}");
                    } else if workspace {
                        trigger = "workspace".into();
                    }
                }
            }
            let (observation, ax_timed_out) = self.compatibility_wait_read(
                &options,
                app.as_ref(),
                intervention.as_ref(),
                control,
                &mut events,
            )?;
            checks += 1;
            matched.clear();
            let now = Instant::now();
            for (index, condition) in options.conditions.iter().enumerate() {
                let holds = self.evaluate_compatibility_wait(
                    index,
                    condition,
                    &mut states[index],
                    observation.as_ref(),
                    app.as_ref(),
                    ax_timed_out,
                    control,
                    &mut events,
                )?;
                states[index].update(holds, &trigger, now);
                if holds {
                    matched.push(index);
                }
            }
            let met = match options.mode {
                WaitMode::Any => !matched.is_empty(),
                WaitMode::All => matched.len() == options.conditions.len(),
            };
            if met {
                matched_at = Some(std::time::SystemTime::now());
                let unresponsive = options.conditions.iter().zip(&states).any(|(condition, state)| {
                    state.holds
                        && matches!(condition, CompatibilityWaitCondition::App { event, .. } if event == "notResponding")
                });
                if !options.observe {
                    observation_skipped = Some("observe_false".to_owned());
                } else if let Some(app) = &app {
                    // Workspace's running list can lag an app launched after this process
                    // started (macOS 27 VM: a live, just-matched app was reported not running).
                    // The direct PID lookup of the same app wins; the list stays a fallback.
                    let alive = native::resolve_target(&AppTarget::Pid { pid: app.pid })
                        .is_ok_and(|live| live.bundle_id == app.bundle_id)
                        || native::applications()
                            .map(|applications| {
                                applications.running.iter().any(|candidate| candidate.pid == app.pid)
                            })
                            .unwrap_or(true);
                    if !alive {
                        observation_skipped = Some("app_not_running".to_owned());
                    } else if unresponsive {
                        observation_skipped = Some("app_not_responding".to_owned());
                    } else {
                        let read = if let Some(value) = observation {
                            Ok(value)
                        } else {
                            self.guarded_observe(
                                ObserveOptions::bounded(
                                    AppTarget::Pid { pid: app.pid },
                                    options.limit,
                                    options.depth,
                                )
                                .passive_only(),
                                control,
                            )
                        };
                        match read {
                            Ok(mut value) => {
                                if let Some(intervention) = &intervention {
                                    value.intervention = intervention.clone();
                                }
                                self.observation_store().retire(&value.observation_id);
                                let original_count = value.elements.len();
                                value.elements.retain(|row| row.depth <= options.depth);
                                value.elements.truncate(options.limit);
                                value.truncated |= value.elements.len() != original_count;
                                final_observation = Some(value);
                            }
                            Err(error) => {
                                observation_error = Some(
                                    serde_json::json!({"code":error.code(),"message":"Final observation unavailable; observe before acting"}),
                                );
                            }
                        }
                    }
                }
                checkpoint(control)?;
                if let Some(app) = &app {
                    self.require_operator(control, app)?;
                }
                if let Some(intervention) = &intervention {
                    self.interventions.validate(intervention)?;
                }
                if let (Some(value), Some(app)) = (&final_observation, &app) {
                    self.observation_store().insert(
                        value.observation_id.clone(),
                        value,
                        ObserveOptions::bounded(
                            AppTarget::Pid { pid: app.pid },
                            options.limit,
                            options.depth,
                        )
                        .passive_only(),
                        control.session_id(),
                        freshness_generation,
                    );
                }
                break true;
            }
            if Instant::now() >= deadline {
                break false;
            }
            let quiet = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(50));
            let quiet_deadline = Instant::now() + quiet;
            while Instant::now() < quiet_deadline {
                checkpoint(control)?;
                std::thread::sleep(
                    Duration::from_millis(10)
                        .min(quiet_deadline.saturating_duration_since(Instant::now())),
                );
            }
        };
        let met = result;
        let observer_stopped = observer
            .as_ref()
            .is_none_or(native::NativeWaitObserver::stop);
        let elapsed = started.elapsed();
        // The condition that started to hold last decided the match.
        let trigger = if met {
            states
                .iter()
                .filter(|state| state.holds)
                .max_by_key(|state| state.matched_at)
                .and_then(|state| state.trigger.clone())
                .unwrap_or_else(|| "initial".into())
        } else {
            "timeout".into()
        };
        Ok(CompatibilityWaitResult {
            focus_guard_events: Vec::new(),
            wait_id: Uuid::new_v4().to_string(),
            matched: met,
            mode: options.mode,
            elapsed_ms: wait_millis(elapsed),
            started_at_epoch_ms: wait_epoch_ms(started_at),
            matched_at_epoch_ms: matched_at.map(wait_epoch_ms),
            matched_conditions: if met { matched } else { Vec::new() },
            trigger,
            conditions: options
                .conditions
                .iter()
                .zip(&states)
                .enumerate()
                .map(|(index, (condition, state))| state.json(index, condition, started))
                .collect(),
            events,
            resources: serde_json::json!({
                "checks": checks,
                "strategy": "native_notifications_and_bounded_reads",
                "observerStopped": observer_stopped,
                "operatorPaused": self.operator.overview().paused,
            }),
            observation: final_observation,
            observation_error,
            observation_skipped,
        })
    }
}
