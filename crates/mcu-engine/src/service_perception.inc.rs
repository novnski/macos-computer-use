include!("service_visual_targets.inc.rs");
include!("service_capture_path.inc.rs");
include!("service_perception_difference.inc.rs");
include!("service_implicit_observe_window.inc.rs");
include!("service_perception_publication.inc.rs");
impl LocalEngine {
    pub(crate) fn perception_session_cleanup_ready(&self, session: &str) -> bool {
        #[cfg(target_os = "macos")]
        {
            native::capture_jobs_for_session(session) == 0
                && perception_native::jobs_for_session(session) == 0
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = session;
            true
        }
    }
    pub(crate) fn cancel_perception_session(&self, session: &str) {
        self.perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear_session(session);
        #[cfg(target_os = "macos")]
        {
            native::policy_release_session(session);
            native::cancel_capture_jobs(session);
            perception_native::cancel_session_jobs(session);
        }
    }

    fn perception_lifecycle(&self, request: &EngineRequest, control: &RequestControl) {
        let mut state = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.prune();
        match request {
            EngineRequest::SessionDisconnected => state.clear_session(control.session_id()),
            EngineRequest::TurnEnded { session_id } => state.clear_session(session_id),
            request if is_native_mutation(request) => {
                state.generation = state.generation.wrapping_add(1);
                if let Some(value) = state.retained.get_mut(control.session_id()) {
                    value.acted = true;
                }
                if let Some(value) = state.retained_display.get_mut(control.session_id()) {
                    value.acted = true;
                }
            }
            _ => {}
        }
    }
    #[cfg(not(target_os = "macos"))]
    fn perceive_pair(
        &self,
        _options: PerceptionOptions,
        _control: &RequestControl,
        _before: Observation,
        _implicit_started: Option<u64>,
        _source_bound: bool,
    ) -> Result<PerceptionResult, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
    #[cfg(target_os = "macos")]
    fn perceive_pair(
        &self,
        options: PerceptionOptions,
        control: &RequestControl,
        before: Observation,
        implicit_started: Option<u64>,
        source_bound: bool,
    ) -> Result<PerceptionResult, EngineError> {
        use perception_state::{Retained, VisualAuthority};
        let generation = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .generation;
        let capture = Arc::new(self.guarded_capture_with_implicit_guard(
            CaptureOptions {
                target: AppTarget::Pid {
                    pid: before.app.pid,
                },
                window_id: options.window_id,
            },
            control,
            implicit_started,
        )?);
        if capture.png.len() > 128 * 1024 * 1024 {
            return Err(perception::error(
                "capture_budget_exceeded",
                "Full-density source exceeds retained perception budget",
            ));
        }
        let (created, captured_at) = capture
            .source_time
            .clone()
            .unwrap_or_else(|| (Instant::now(), chrono::Utc::now().to_rfc3339()));
        let (width, height) = options
            .image
            .size(capture.pixel_width, capture.pixel_height);
        let mut ocr = options
            .text
            .as_ref()
            .map(|text| perception_native::recognize(&capture, text, width, height, control))
            .transpose()?;
        let mut marks = options
            .marks
            .as_ref()
            .map(|marks| {
                perception_native::marks(
                    &capture,
                    &before,
                    marks,
                    &options.image,
                    options.observe.window_id == Some(capture.window_id),
                    control,
                )
            })
            .transpose()?;
        let crop = ElementFrame {
            x: 0.0,
            y: 0.0,
            width: f64::from(capture.pixel_width),
            height: f64::from(capture.pixel_height),
        };
        let prepared = if options.include_screenshot
            && options.marks.as_ref().is_none_or(|marks| marks.annotate)
        {
            let encoded = perception_native::encode(
                &capture.png,
                capture.pixel_width,
                capture.pixel_height,
                crop,
                &options.image,
                marks
                    .as_ref()
                    .filter(|_| options.marks.as_ref().is_some_and(|value| value.annotate)),
                capture.frame,
                control,
            )?;
            Some(encoded)
        } else {
            None
        };
        // A long Vision run does not extend the authority of the pre-capture tree. Require a
        // fresh passive tree after all image processing, and bind only that returned authority.
        let after = if source_bound {
            self.guarded_refresh_observe_exact(
                options.observe.clone().passive_only(),
                &before.observation_id,
                control,
            )?
        } else {
            self.guarded_observe(options.observe.clone().passive_only(), control)?
        };
        let after_id = after.observation_id.clone();
        let mut published_capture_id: Option<String> = None;
        let finish = (|| {
            perception_validate_pair(&before, &after, options.observe.max_depth)?;
            self.interventions.validate(&before.intervention)?;
            self.interventions.validate(&after.intervention)?;
            self.require_operator(control, &capture.app)?;
            native::perception_validate_capture(&capture, control)?;
            if let Some(started) = implicit_started {
                native::implicit_observe_require_visible(capture.app.pid, started, control)?;
            }
            let window = after
                .windows
                .iter()
                .find(|window| window.window_id == capture.window_id)
                .cloned()
                .ok_or_else(|| perception::captured_window_absent(capture.window_id, &after))?;
            let now = Instant::now();
            let returned_image = prepared.is_some();
            // A request exposing text/marks needs an AX/visual observation as well as pixel
            // authority, even if an internal caller also requested screenshot authority.
            let standalone_capture =
                options.capture_authority && options.text.is_none() && options.marks.is_none();
            let retained = Retained {
                capture: capture.clone(),
                id: if standalone_capture && returned_image {
                    after_id.clone()
                } else {
                    Uuid::new_v4().to_string()
                },
                captured_at,
                created,
                returned_width: width,
                returned_height: height,
                acted: false,
            };
            let capture_id = retained.id.clone();
            let mut targets = HashMap::new();
            let mut intents = HashMap::new();
            if let Some(ocr) = &ocr {
                for line in &ocr.lines {
                    targets.insert(line.id.clone(), line.bounds);
                    intents.insert(
                        line.id.clone(),
                        serde_json::json!({"kind":"text","text":line.text}),
                    );
                    for word in &line.words {
                        targets.insert(word.id.clone(), word.bounds);
                        intents.insert(
                            word.id.clone(),
                            serde_json::json!({"kind":"text","text":word.text}),
                        );
                    }
                }
            }
            if let Some(marks) = &marks {
                for mark in &marks.marks {
                    targets.insert(mark.id.clone(), mark.bounds);
                    intents.insert(
                        mark.id.clone(),
                        if let Some(id) = &mark.element_id {
                            serde_json::json!({"kind":"element","elementId":id,"text":mark.label})
                        } else if !mark.label.is_empty() {
                            serde_json::json!({"kind":"text","text":mark.label})
                        } else {
                            serde_json::json!({"kind":"shape","source":mark.source})
                        },
                    );
                }
            }
            let screenshot = prepared.map(|encoded| {
                let mut image = perception_image(&retained, crop, encoded);
                if let Some(marks) = &marks {
                    image.annotated = Some(true);
                    image.mark_count = Some(marks.count);
                }
                image
            });
            let ax_quality = Some(ax_quality::report(&after, marks.as_ref()));
            control.check_before_dispatch()?;
            // For private source-bound pairs, the post-read must still own the app before
            // touching visual or retained state. Hold store→perception with no native I/O.
            let mut source_store = source_bound.then(|| self.observation_store());
            if let Some(store) = source_store.as_mut() {
                let live = store.get_for_pixel(&after_id, control.session_id())?;
                if live.authority_family != after_id
                    || live.authority_kind != ObservationAuthorityKind::Observation
                    || live.app.pid != after.app.pid
                    || live.app.bundle_id != after.app.bundle_id
                {
                    return Err(EngineError::StaleObservation);
                }
                self.structured.require_explicit_observation(
                    control.session_id(),
                    live.app.pid,
                    live.freshness_generation,
                )?;
            }
            if returned_image {
                if let Some(store) = source_store.as_mut() {
                    if standalone_capture {
                        store.mark_capture_only(
                            &after_id,
                            control.session_id(),
                            (width, height),
                        )?;
                    } else {
                        store.add_capture_alias(
                            &after_id,
                            capture_id.clone(),
                            control.session_id(),
                            (width, height),
                        )?;
                    }
                } else {
                    self.register_perception_capture_alias(
                        &after_id,
                        &capture_id,
                        standalone_capture,
                        (width, height),
                        control,
                    )?;
                }
                published_capture_id = Some(capture_id.clone());
            }
            let mut state = self
                .perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.generation != generation {
                return Err(perception::error(
                    "observation_changed",
                    "Input was admitted during image pairing; observe again",
                ));
            }
            state.visual.retain(|_, value| {
                value.owner != control.session_id() || value.capture.app.pid != capture.app.pid
            });
            state.visual.insert(
                after_id.clone(),
                VisualAuthority {
                    owner: control.session_id().into(),
                    created: now,
                    generation,
                    capture: capture.clone(),
                    window,
                    capture_space: (standalone_capture && returned_image)
                        .then_some((width, height)),
                    targets,
                    intents,
                },
            );
            if screenshot.is_some() {
                state.retained_display.remove(control.session_id());
                state.retained.insert(control.session_id().into(), retained);
            }
            state.prune();
            if !state.visual.contains_key(&after_id)
                || returned_image
                    && !state
                        .retained
                        .get(control.session_id())
                        .is_some_and(|value| value.id == capture_id)
            {
                return Err(perception::error(
                    "capture_budget_exceeded",
                    "The paired image authority could not be retained",
                ));
            }
            drop(state);
            drop(source_store);
            self.verify_perception_publication(
                &after,
                &capture_id,
                returned_image,
                generation,
                control,
            )?;
            if let Some(started) = implicit_started {
                native::implicit_observe_require_visible(capture.app.pid, started, control)?;
            }
            Ok(PerceptionResult {
                ax_quality,
                observation: after,
                screenshot,
                screenshot_skipped: None,
                ocr: ocr.take(),
                marks: marks.take(),
            })
        })();
        if finish.is_err() {
            self.discard_perception_publication(
                &after_id,
                published_capture_id.as_deref(),
                control,
            );
        }
        finish
    }
    fn guarded_zoom(
        &self,
        options: ZoomOptions,
        control: &RequestControl,
    ) -> Result<PerceptionImage, EngineError> {
        options.image.validate()?;
        if options.region.is_some() == options.image_region.is_some() {
            return Err(perception::error(
                "invalid_input",
                "Supply exactly one of region or imageRegion",
            ));
        }
        for region in [options.region, options.image_region].into_iter().flatten() {
            perception::valid_region(region)?;
        }
        if options.image_size.is_some_and(|size| {
            size.width == 0 || size.height == 0 || size.width > 16384 || size.height > 16384
        }) {
            return Err(perception::error(
                "invalid_input",
                "imageSize must contain bounded positive dimensions",
            ));
        }
        self.operator.require_allowed(control.session_id(), None)?;
        control.check_before_dispatch()?;
        #[cfg(target_os = "macos")]
        if self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retained_display
            .contains_key(control.session_id())
        {
            return self.guarded_display_zoom(options, control);
        }
        let retained = {
            self.perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .retained
                .get(control.session_id())
                .cloned()
        }
        .ok_or_else(|| {
            perception::error(
                "no_capture",
                "This session has no screenshot; zoom never captures",
            )
        })?;
        if options
            .window_id
            .is_some_and(|id| id != retained.capture.window_id)
        {
            return Err(perception::error(
                "capture_mismatch",
                "The retained screenshot belongs to another window",
            ));
        }
        self.require_operator(control, &retained.capture.app)?;
        #[cfg(not(target_os = "macos"))]
        {
            let _ = retained;
            Err(EngineError::UnsupportedPlatform)
        }
        #[cfg(target_os = "macos")]
        {
            if let Err(error) = native::perception_validate_retained(&retained.capture, control) {
                self.perception
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .clear_session(control.session_id());
                return Err(error);
            }
            let (width, height) = options
                .image_size
                .map(|size| (size.width, size.height))
                .unwrap_or((retained.returned_width, retained.returned_height));
            let crop = perception_state::pixel_crop(
                retained.capture.frame,
                retained.capture.pixel_width,
                retained.capture.pixel_height,
                options.region,
                options.image_region,
                width,
                height,
            )?;
            let encoded = perception_native::encode(
                &retained.capture.png,
                retained.capture.pixel_width,
                retained.capture.pixel_height,
                crop,
                &options.image,
                None,
                retained.capture.frame,
                control,
            )?;
            self.require_operator(control, &retained.capture.app)?;
            native::perception_validate_retained(&retained.capture, control)?;
            control.check_before_dispatch()?;
            Ok(perception_image(&retained, crop, encoded))
        }
    }
}
#[cfg(target_os = "macos")]
fn perception_image(
    retained: &perception_state::Retained,
    crop: ElementFrame,
    encoded: perception_native::Encoded,
) -> PerceptionImage {
    let source = &retained.capture;
    let points =
        perception_state::screen_rect(source.frame, source.pixel_width, source.pixel_height, crop);
    let inside = perception::regions_in(&source.redacted_regions, points);
    PerceptionImage {
        annotated: None,
        mark_count: None,
        display_id: None,
        capture_id: retained.id.clone(),
        window_id: source.window_id,
        mime_type: encoded.mime_type,
        data: encoded.data,
        pixel_width: encoded.width,
        pixel_height: encoded.height,
        source_pixel_width: source.pixel_width,
        source_pixel_height: source.pixel_height,
        bounds: source.frame,
        pixels_per_point: f64::from(encoded.width) / points.width,
        pixels_per_point_y: f64::from(encoded.height) / points.height,
        captured_at: retained.captured_at.clone(),
        age_ms: retained
            .created
            .elapsed()
            .as_millis()
            .min(u128::from(u64::MAX)) as u64,
        acted_since: retained.acted,
        redactions: inside.len(),
        redacted_regions: inside,
        redaction: perception::RedactionReport::scan(),
        source_region: crop,
        region: points,
        image_region: ElementFrame {
            x: crop.x * f64::from(retained.returned_width) / f64::from(source.pixel_width),
            y: crop.y * f64::from(retained.returned_height) / f64::from(source.pixel_height),
            width: crop.width * f64::from(retained.returned_width) / f64::from(source.pixel_width),
            height: crop.height * f64::from(retained.returned_height)
                / f64::from(source.pixel_height),
        },
        windows: None,
        excluded: None,
        app_rules: None,
        background: None,
    }
}
