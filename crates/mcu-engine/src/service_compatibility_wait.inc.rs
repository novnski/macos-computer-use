#[derive(Default)]
struct CompatibilityWaitState {
    baseline: bool,
    ids: HashSet<String>,
    values: HashMap<String, Option<u64>>,
    focus: Option<String>,
    latched: bool,
    signature: Option<u64>,
    changed: Option<Instant>,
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

fn validate_compatibility_wait(options: &CompatibilityWaitOptions) -> Result<(), EngineError> {
    use CompatibilityWaitCondition as C;
    let bad = |message: &str| EngineError::InvalidInput(format!("invalid_condition: {message}"));
    if options.conditions.is_empty()
        || options.conditions.len() > 16
        || options.timeout_ms > 120_000
        || !(10..=5000).contains(&options.recheck_ms)
        || !(1..=2000).contains(&options.limit)
        || !(1..=30).contains(&options.depth)
    {
        return Err(bad("wait bounds exceeded"));
    }
    for condition in &options.conditions {
        let selector = match condition {
            C::Element {
                state,
                selector,
                from_value,
            } => {
                if !matches!(
                    state.as_str(),
                    "appears" | "disappears" | "enabled" | "focused" | "valueChanged"
                ) || from_value
                    .as_ref()
                    .is_some_and(|value| value.len() > 100_000)
                {
                    return Err(bad("invalid element condition"));
                }
                Some(selector)
            }
            C::FocusChanged { selector } => selector.as_ref(),
            _ => None,
        };
        if selector.is_some_and(|selector| {
            [
                &selector.role,
                &selector.subrole,
                &selector.title,
                &selector.identifier,
                &selector.description,
            ]
            .iter()
            .any(|value| value.as_ref().is_some_and(|value| value.len() > 4000))
                || selector
                    .value
                    .as_ref()
                    .is_some_and(|value| value.len() > 100_000)
        }) {
            return Err(bad("selector exceeds bounds"));
        }
        match condition {
            C::Element { .. } | C::FocusChanged { .. } | C::VisualSettle { .. }
                if options.target.is_none() =>
            {
                return Err(bad("this condition requires target"));
            }
            C::Window {
                event,
                window_type,
                title,
                ..
            } => {
                if options.target.is_none()
                    || !matches!(event.as_str(), "created" | "closed")
                    || window_type.as_ref().is_some_and(|value| {
                        !matches!(value.as_str(), "any" | "window" | "sheet" | "dialog")
                    })
                    || title.as_ref().is_some_and(|value| value.len() > 4000)
                {
                    return Err(bad("invalid window condition"));
                }
            }
            C::App {
                event,
                bundle_id,
                threshold_ms,
            } => {
                if !matches!(event.as_str(), "launched" | "terminated" | "notResponding")
                    || bundle_id
                        .as_ref()
                        .is_some_and(|value| value.is_empty() || value.len() > 1024)
                    || event == "launched" && bundle_id.is_none()
                    || event == "terminated" && bundle_id.is_none() && options.target.is_none()
                    || event == "notResponding" && (bundle_id.is_some() || options.target.is_none())
                    || threshold_ms.is_some_and(|value| !(250..=10_000).contains(&value))
                {
                    return Err(bad("invalid app condition"));
                }
            }
            C::VisualSettle {
                quiet_ms,
                window_id,
            } if quiet_ms.is_some_and(|value| !(100..=10_000).contains(&value))
                || *window_id == Some(0) =>
            {
                return Err(bad("invalid visual settle condition"));
            }
            C::File {
                path,
                state,
                stable_ms,
            } if !path.starts_with('/')
                || path.contains('\0')
                || path.len() > 1024
                || !matches!(state.as_str(), "exists" | "stable")
                || stable_ms.is_some_and(|value| !(100..=60_000).contains(&value)) =>
            {
                return Err(bad("invalid file condition"));
            }
            _ => {}
        }
    }
    Ok(())
}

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
        let result = self.run_compatibility_wait(options, app, intervention, states, observer, control);
        activity.outcome = Some(WaitOutcome::of(&result));
        result
    }

    fn run_compatibility_wait(
        &self,
        options: CompatibilityWaitOptions,
        app: Option<RunningApplication>,
        intervention: Option<InterventionStatus>,
        mut states: Vec<CompatibilityWaitState>,
        observer: Option<native::NativeWaitObserver>,
        control: &RequestControl,
    ) -> Result<CompatibilityWaitResult, EngineError> {
        validate_compatibility_wait(&options)?;
        let started = Instant::now();
        let deadline = started + Duration::from_millis(options.timeout_ms);
        let mut checks = 0u64;
        let mut matched = Vec::new();
        let mut final_observation = None;
        let mut observation_error = None;
        let mut events =
            serde_json::json!({"axReads":0,"captures":0,"fileChecks":0,"applicationReads":0});
        loop {
            control.check_before_dispatch()?;
            self.operator.require_allowed(control.session_id(), None)?;
            if let Some(app) = &app {
                self.require_operator(control, app)?;
            }
            if let Some(intervention) = &intervention {
                self.interventions.validate(intervention)?;
            }
            let freshness_generation = self.structured.generation();
            let (observation, ax_timed_out) = self.compatibility_wait_read(
                &options,
                app.as_ref(),
                intervention.as_ref(),
                control,
                &mut events,
            )?;
            if let Some(observer) = &observer {
                for event in observer.drain()? {
                    let field = if event.app.is_some() {
                        "workspaceNotifications"
                    } else {
                        "axNotifications"
                    };
                    events[field] = serde_json::json!(events[field].as_u64().unwrap_or(0) + 1);
                    for (condition, state) in options.conditions.iter().zip(&mut states) {
                        latch_compatibility_wait_event(condition, state, &event, app.as_ref());
                    }
                }
            }
            checks += 1;
            matched.clear();
            for (index, condition) in options.conditions.iter().enumerate() {
                if self.evaluate_compatibility_wait(
                    condition,
                    &mut states[index],
                    observation.as_ref(),
                    app.as_ref(),
                    ax_timed_out,
                    control,
                    &mut events,
                )? {
                    matched.push(index);
                }
            }
            let met = match options.mode {
                WaitMode::Any => !matched.is_empty(),
                WaitMode::All => matched.len() == options.conditions.len(),
            };
            if met {
                if options.observe
                    && let Some(app) = &app
                {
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
                control.check_before_dispatch()?;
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
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            let quiet = deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(50));
            let quiet_deadline = Instant::now() + quiet;
            while Instant::now() < quiet_deadline {
                control.check_before_dispatch()?;
                std::thread::sleep(
                    Duration::from_millis(10)
                        .min(quiet_deadline.saturating_duration_since(Instant::now())),
                );
            }
        }
        let met = match options.mode {
            WaitMode::Any => !matched.is_empty(),
            WaitMode::All => matched.len() == options.conditions.len(),
        };
        let observer_stopped = observer
            .as_ref()
            .is_none_or(native::NativeWaitObserver::stop);
        Ok(CompatibilityWaitResult {focus_guard_events:Vec::new(),wait_id:Uuid::new_v4().to_string(),matched:met,mode:options.mode,elapsed_ms:started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64,matched_conditions:matched,trigger:if met{"condition"}else{"timeout"}.into(),conditions:states.iter().enumerate().map(|(index,state)|serde_json::json!({"index":index,"latched":state.latched,"baselineAvailable":state.baseline})).collect(),events,resources:serde_json::json!({"checks":checks,"strategy":"native_notifications_and_bounded_reads","observerStopped":observer_stopped}),observation:final_observation,observation_error,observation_skipped:(!options.observe).then(||"observe_false".into())})
    }
}
