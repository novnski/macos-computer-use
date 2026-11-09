// A refresh may mint a replacement family only while its exact source remains live.
struct RefreshSource {
    id: String,
    expected: StoredObservation,
}

impl LocalEngine {
    /// A hidden refresh may use a live explicit source family or an already published look,
    /// never mere session birth. Its new family keeps the clock sampled before that check.
    fn guarded_refresh_observe(
        &self,
        options: ObserveOptions,
        source: Option<String>,
        control: &RequestControl,
    ) -> Result<Observation, EngineError> {
        self.guarded_refresh_observe_inner(options, source, false, control)
    }

    // Internal batch reads must replace the supplied live family, never a newer published look.
    fn guarded_refresh_observe_exact(
        &self,
        options: ObserveOptions,
        source: &str,
        control: &RequestControl,
    ) -> Result<Observation, EngineError> {
        self.guarded_refresh_observe_inner(options, Some(source.to_owned()), true, control)
    }

    fn guarded_refresh_observe_inner(
        &self,
        mut options: ObserveOptions,
        source: Option<String>,
        exact_source: bool,
        control: &RequestControl,
    ) -> Result<Observation, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        let app = native::resolve_target(&options.target)?;
        self.require_operator(control, &app)?;
        let generation = self.structured.generation();
        let explicit = source.as_deref().and_then(|id| {
            self.observation_store()
                .get_for_pixel(id, control.session_id())
                .ok()
                .filter(|stored| {
                    stored.app.pid == app.pid
                        && stored.app.bundle_id == app.bundle_id
                        && self
                            .structured
                            .require_explicit_observation(
                                control.session_id(),
                                app.pid,
                                stored.freshness_generation,
                            )
                            .is_ok()
                })
                .map(|stored| RefreshSource {
                    id: id.to_owned(),
                    expected: stored,
                })
        });
        let source = if let Some(explicit) = explicit {
            explicit
        } else {
            if exact_source {
                return Err(EngineError::StaleObservation);
            }
            let id = self
                .structured
                .published_look_id(control.session_id(), app.pid)?;
            let stored = self
                .observation_store()
                .get_for_pixel(&id, control.session_id())?;
            if stored.app.pid != app.pid || stored.app.bundle_id != app.bundle_id {
                return Err(EngineError::StaleObservation);
            }
            self.structured.require_explicit_observation(
                control.session_id(),
                app.pid,
                stored.freshness_generation,
            )?;
            RefreshSource {
                id,
                expected: stored,
            }
        };
        self.interventions.validate(&source.expected.intervention)?;
        self.revalidate_capture_for_dispatch(&source.expected, control)?;
        options.target = AppTarget::Pid { pid: app.pid };
        let observation =
            self.guarded_observe_at_generation(options, control, Some(generation), Some(source))?;
        if observation.app.pid != app.pid || observation.app.bundle_id != app.bundle_id {
            self.observation_store().retire(&observation.observation_id);
            return Err(EngineError::StaleObservation);
        }
        Ok(observation)
    }

    fn check_refresh_source(
        &self,
        source: &RefreshSource,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        self.require_operator(control, &source.expected.app)?;
        self.interventions.validate(&source.expected.intervention)?;
        self.revalidate_capture_for_dispatch(&source.expected, control)
    }

    // Caller holds the store through validation and replacement. No native I/O here.
    fn check_refresh_source_locked(
        &self,
        source: &RefreshSource,
        store: &mut ObservationStore,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        let live = store.get_for_pixel(&source.id, control.session_id())?;
        if live.authority_mode != source.expected.authority_mode
            || live.elements != source.expected.elements
            || live.authority_family != source.expected.authority_family
            || live.authority_kind != source.expected.authority_kind
            || live.created != source.expected.created
            || live.freshness_generation != source.expected.freshness_generation
            || live.app.pid != source.expected.app.pid
            || live.app.bundle_id != source.expected.app.bundle_id
        {
            return Err(EngineError::StaleObservation);
        }
        self.structured.require_explicit_observation(
            control.session_id(),
            live.app.pid,
            live.freshness_generation,
        )
    }
}
