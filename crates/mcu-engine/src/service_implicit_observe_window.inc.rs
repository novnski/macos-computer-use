enum ImplicitObservePreparation {
    Continue(Option<u64>),
    Skipped(Box<PerceptionResult>),
}

impl LocalEngine {
    fn guarded_perceive(
        &self,
        options: PerceptionOptions,
        control: &RequestControl,
    ) -> Result<PerceptionResult, EngineError> {
        self.guarded_perceive_with_source(options, None, control)
    }

    fn guarded_perceive_from_source(
        &self,
        options: PerceptionOptions,
        source: &str,
        control: &RequestControl,
    ) -> Result<PerceptionResult, EngineError> {
        self.guarded_perceive_with_source(options, Some(source), control)
    }

    fn guarded_perceive_with_source(
        &self,
        mut options: PerceptionOptions,
        source: Option<&str>,
        control: &RequestControl,
    ) -> Result<PerceptionResult, EngineError> {
        if options.window_id.is_none() {
            options.window_id = options.observe.window_id;
        }
        if options.window_id.is_some() {
            options.observe.window_id = options.window_id;
        }
        options.image.validate()?;
        if let Some(text) = &options.text {
            text.validate()?;
        }
        if let Some(marks) = &options.marks {
            marks.validate()?;
        }
        control.check_before_dispatch()?;
        self.operator.require_allowed(control.session_id(), None)?;
        #[cfg(target_os = "macos")]
        if options.include_screenshot || options.text.is_some() || options.marks.is_some() {
            let mut grants = native::permissions();
            if grants.screen_capture.unresolved
                || grants.screen_capture.prompt == CapturePromptState::Visible
            {
                // A new request may refresh cached prompt evidence, but only a complete
                // passive absence read can clear pending history.
                grants = native::permissions_with_confirmation();
            }
            if !grants.screen_recording {
                return Err(EngineError::ScreenRecordingNotAllowed);
            }
            if grants.screen_capture.unresolved
                || grants.screen_capture.prompt == CapturePromptState::Visible
            {
                return Err(EngineError::ScreenRecordingConsentRequired);
            }
        }
        let read_started = std::time::Instant::now();
        let implicit_started =
            match self.prepare_implicit_observation(&mut options, source, control)? {
                ImplicitObservePreparation::Continue(started) => started,
                ImplicitObservePreparation::Skipped(result) => return Ok(*result),
            };
        let pairing =
            options.include_screenshot || options.text.is_some() || options.marks.is_some();
        let before = match if let Some(source) = source {
            self.guarded_refresh_observe_exact(options.observe.clone(), source, control)
        } else {
            self.guarded_observe(options.observe.clone(), control)
        } {
            // A requested window the app does not have now (legacy Observation.swift).
            Err(EngineError::WindowNotFound) if pairing && options.window_id.is_some() => {
                return Err(perception::error(
                    "wrong_window",
                    &format!(
                        "Window {} is not one of the app's windows now. Nothing was captured; omit windowId to capture its frontmost window.",
                        options.window_id.unwrap_or_default()
                    ),
                ));
            }
            result => result?,
        };
        // The Dock and other system UI never have a window to capture (round 3, 1dac89be).
        #[cfg(target_os = "macos")]
        if options.include_screenshot
            && before.windows.is_empty()
            && native::is_system_ui_surface(&before.app)
        {
            self.observation_store().retire(&before.observation_id);
            return Err(perception::error(
                "window_not_found",
                &format!(
                    "{} has no window of its own to capture (it is system UI). Nothing was captured. macos_observe lists its elements, and macos_screenshot {{displayId}} shows the display it draws on.",
                    before.app.name
                ),
            ));
        }
        if !options.include_screenshot && options.text.is_none() && options.marks.is_none() {
            let ax_quality = Some(ax_quality::report(&before, None));
            return Ok(PerceptionResult {
                search: None,
                ax_quality,
                observation: before,
                screenshot: None,
                screenshot_skipped: None,
                ocr: None,
                marks: None,
                coherence: None,
                capture_attempts: None,
            });
        }
        let before_id = before.observation_id.clone();
        let result =
            self.perceive_pair(options, control, before, implicit_started, source.is_some());
        // Before authority never outlives this transaction, even when capture/recognition fails.
        self.observation_store().retire(&before_id);
        // A source-bound read (a batch's visual step) loses to any capture of the same window
        // that completed while it ran: that capture is the newest, so these pixels are stale.
        // Keep the winner's look, retire ours, and dispatch nothing from it.
        if let (Some(_), Ok(perceived)) = (source, &result)
            && self.lost_capture_race(perceived, read_started)
        {
            self.discard_perception_publication(
                &perceived.observation.observation_id,
                perceived.screenshot.as_ref().map(|image| image.capture_id.as_str()),
                control,
            );
            return Err(EngineError::StaleObservation);
        }
        result
    }

    fn lost_capture_race(&self, perceived: &PerceptionResult, started: std::time::Instant) -> bool {
        let ours = perceived.observation.observation_id.as_str();
        let capture = perceived.screenshot.as_ref().map(|image| image.capture_id.as_str());
        let state = self.perception.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(own) = state.visual.get(ours) else {
            return false;
        };
        state.visual.iter().any(|(id, other)| {
            id != ours
                && Some(id.as_str()) != capture
                && other.capture.app.pid == own.capture.app.pid
                && other.window.window_id == own.window.window_id
                && other.created > started
        })
    }
    fn prepare_implicit_observation(
        &self,
        options: &mut PerceptionOptions,
        source: Option<&str>,
        control: &RequestControl,
    ) -> Result<ImplicitObservePreparation, EngineError> {
        let readiness = self.implicit_observe_readiness(options, control)?;
        if let Some((started, false)) = readiness {
            let observation = if let Some(source) = source {
                self.guarded_refresh_observe_exact(
                    options.observe.clone().passive_only(),
                    source,
                    control,
                )?
            } else {
                self.guarded_observe(options.observe.clone().passive_only(), control)?
            };
            if let Err(error) = self.require_operator(control, &observation.app) {
                self.observation_store().retire(&observation.observation_id);
                return Err(error);
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = self.validate_implicit_observe_skip(&observation, started, control)
            {
                self.observation_store().retire(&observation.observation_id);
                return Err(error);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = started;
            return Ok(ImplicitObservePreparation::Skipped(Box::new(PerceptionResult {
                search: None,
                ax_quality: Some(ax_quality::report(&observation, None)),
                observation,
                screenshot: None,
                screenshot_skipped: Some(perception::ScreenshotSkipped {
                    code: "window_not_found".into(),
                    message:
                        "The app has no available window to capture; observe again when it appears"
                            .into(),
                }),
                ocr: None,
                marks: None,
                coherence: None,
                capture_attempts: None,
            })));
        }
        Ok(ImplicitObservePreparation::Continue(
            readiness.map(|(started, _)| started),
        ))
    }

    #[cfg(target_os = "macos")]
    fn validate_implicit_observe_skip(
        &self,
        observation: &Observation,
        started: u64,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        native::implicit_observe_require_identity(observation.app.pid, started, control)?;
        let mut grants = native::permissions();
        if grants.screen_capture.unresolved
            || grants.screen_capture.prompt == CapturePromptState::Visible
        {
            grants = native::permissions_with_confirmation();
        }
        if !grants.accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        if !grants.screen_recording {
            return Err(EngineError::ScreenRecordingNotAllowed);
        }
        if grants.screen_capture.unresolved
            || grants.screen_capture.prompt == CapturePromptState::Visible
        {
            return Err(EngineError::ScreenRecordingConsentRequired);
        }
        control.check_before_dispatch()?;
        self.require_operator(control, &observation.app)
    }

    #[cfg(target_os = "macos")]
    fn implicit_observe_readiness(
        &self,
        options: &mut PerceptionOptions,
        control: &RequestControl,
    ) -> Result<Option<(u64, bool)>, EngineError> {
        if !options.allow_missing_screenshot
            || options.capture_authority
            || !options.include_screenshot
            || options.window_id.is_some()
            || options.observe.window_id.is_some()
            || options.text.is_some()
            || options.marks.is_some()
        {
            return Ok(None);
        }
        let app = native::resolve_target(&options.observe.target)?;
        self.require_operator(control, &app)?;
        let readiness = native::await_implicit_observe_window(&app, control)?;
        self.require_operator(control, &app)?;
        options.observe.target = AppTarget::Pid { pid: app.pid };
        Ok(Some(readiness))
    }

    #[cfg(not(target_os = "macos"))]
    fn implicit_observe_readiness(
        &self,
        _options: &mut PerceptionOptions,
        _control: &RequestControl,
    ) -> Result<Option<(u64, bool)>, EngineError> {
        Ok(None)
    }
}
