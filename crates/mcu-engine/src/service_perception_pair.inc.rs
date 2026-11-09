include!("service_perception_pair_support.inc.rs");

// The macOS paired read: capture, prepare, read again, validate, publish
// (docs/features/rust-paired-coherence.md).
impl LocalEngine {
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
        // One monitor for every attempt; counts reset between attempts.
        let started = Instant::now();
        let started_at = chrono::Utc::now().to_rfc3339();
        let deadline = started + Duration::from_secs(8);
        let monitor = native::pair_monitor(before.app.pid, control)?;
        monitor.watch(&before.elements, control);
        let original_before = before.observation_id.clone();
        let mut before = before;
        let mut attempts = 0_u32;
        let (capture, created, captured_at, width, height, mut ocr, mut marks, crop, prepared, after, verdict) = loop {
            attempts += 1;
            let attempt_started = Instant::now();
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
            let ocr = options
                .text
                .as_ref()
                .map(|text| perception_native::recognize(&capture, text, width, height, control))
                .transpose()?;
            let marks = options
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
            let mut after = if source_bound {
                self.guarded_refresh_observe_exact(
                    options.observe.clone().passive_only(),
                    &before.observation_id,
                    control,
                )?
            } else {
                self.guarded_observe(options.observe.clone().passive_only(), control)?
            };
            self.apply_suffix_pair_guard(&mut before, &mut after, PrefixPairGuard {
                options: &options, control, monitor: &monitor, capture: &capture,
                generation, source_bound,
            })?;
            let verdict = perception_pair_verdict(&before, &after, &monitor);
            let PairVerdict::Differs { opening } = verdict else {
                break (capture, created, captured_at, width, height, ocr, marks, crop, prepared, after, verdict);
            };
            // A UI still settling: wait for accessibility to go quiet and read again. Input from
            // anyone else never retries, and a retry only reads and captures again.
            let input_free = self
                .perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .generation
                == generation
                && self.interventions.validate(&before.intervention).is_ok()
                && self.interventions.validate(&after.intervention).is_ok();
            let opening = opening && started.elapsed() < Duration::from_secs(5);
            let (quiet, wait, limit) = if opening {
                (Duration::from_millis(400), Duration::from_millis(500), 8)
            } else {
                (Duration::from_millis(250), Duration::from_millis(250), 3)
            };
            let room = deadline
                .saturating_duration_since(Instant::now())
                .saturating_sub(attempt_started.elapsed().mul_f64(1.5) + Duration::from_millis(300));
            if !source_bound && input_free && attempts < limit && room >= wait {
                monitor.wait_for_quiet(
                    quiet,
                    room.min(Duration::from_secs(if opening { 3 } else { 1 })),
                    if opening { wait } else { Duration::ZERO },
                    control,
                );
                monitor.reset();
                // Nothing from this attempt is returned.
                self.observation_store().retire(&after.observation_id);
                if before.observation_id != original_before {
                    self.observation_store().retire(&before.observation_id);
                }
                before = self.guarded_observe(options.observe.clone(), control)?;
                monitor.watch(&before.elements, control);
                continue;
            }
            // The UI never settled. Only macos_observe may present the tree without its image.
            if options.allow_missing_screenshot
                && !options.capture_authority
                && options.text.is_none()
                && options.marks.is_none()
                && !source_bound
            {
                if before.observation_id != original_before {
                    self.observation_store().retire(&before.observation_id);
                }
                return Ok(PerceptionResult {
                    search: None,
                    ax_quality: Some(ax_quality::report(&after, None)),
                    observation: after,
                    screenshot: None,
                    screenshot_skipped: Some(perception::ScreenshotSkipped {
                        code: "observation_changed".into(),
                        message: format!(
                            "The window kept changing while it was captured ({attempts} attempts); this is the tree alone. Observe again for a paired image, or take macos_screenshot for pixels."
                        ),
                    }),
                    ocr: None,
                    marks: None,
                    coherence: None,
                    capture_attempts: Some(attempts),
                });
            }
            break (capture, created, captured_at, width, height, ocr, marks, crop, prepared, after, verdict);
        };
        let extra_before = (before.observation_id != original_before).then(|| before.observation_id.clone());
        let after_id = after.observation_id.clone();
        let mut published_capture_id: Option<String> = None;
        let finish = (|| {
            match &verdict {
                PairVerdict::Strict => {
                    perception_validate_pair(&before, &after, options.observe.max_depth)?;
                }
                PairVerdict::Layout(_) => perception_validate_pair(
                    &perception_layout_copy(&before),
                    &perception_layout_copy(&after),
                    options.observe.max_depth,
                )?,
                PairVerdict::Differs { .. } => {
                    perception_validate_pair(&before, &after, options.observe.max_depth)?;
                    return Err(perception::error(
                        "observation_changed",
                        &format!(
                            "Accessibility changed during capture ({} notifications); the image and tree were discarded. Observe again before acting.",
                            monitor.generation()
                        ),
                    ));
                }
            }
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
                authority_mode: after.authority_mode,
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
            // A screenshot without windowId names the rule that chose its window and lists the
            // app's other windows when it has several (docs/features/tool-loop.md).
            let others = after
                .windows
                .iter()
                .filter(|window| window.on_screen && window.window_id != capture.window_id)
                .take(8)
                .map(|window| serde_json::json!({"windowId": window.window_id, "title": window.title}))
                .collect::<Vec<_>>();
            let choice = (standalone_capture && options.window_id.is_none() && !others.is_empty())
                .then_some(capture.window_choice)
                .flatten();
            let screenshot = prepared.map(|encoded| {
                let mut image = perception_image(&retained, crop, encoded);
                if let Some(choice) = choice {
                    image.window_choice = Some(choice.into());
                    image.other_windows = Some(others.clone());
                }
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
                    authority_mode: after.authority_mode,
                    authority_identities: if after.authority_mode == ObservationAuthorityMode::RetainedElementsOnly {
                        after.elements.iter().map(|row| (row.id.clone(), row.identity_hash)).collect()
                    } else { Vec::new() },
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
            let coherence = pair_coherence_metadata(&capture, &after, &verdict, &monitor, &started_at);
            Ok(PerceptionResult {
                search: None,
                ax_quality,
                observation: after,
                screenshot,
                screenshot_skipped: None,
                ocr: ocr.take(),
                marks: marks.take(),
                coherence: Some(coherence),
                capture_attempts: (attempts > 1).then_some(attempts),
            })
        })();
        if let Some(id) = &extra_before {
            self.observation_store().retire(id);
        }
        if finish.is_err() {
            self.discard_perception_publication(
                &after_id,
                published_capture_id.as_deref(),
                control,
            );
        }
        finish
    }
}
