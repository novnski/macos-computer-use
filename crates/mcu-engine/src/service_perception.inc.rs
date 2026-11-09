include!("service_visual_targets.inc.rs");
include!("service_capture_path.inc.rs");
include!("service_perception_difference.inc.rs");
include!("service_perception_pairing.inc.rs");
include!("service_perception_pair.inc.rs");
include!("service_implicit_observe_window.inc.rs");
include!("service_perception_publication.inc.rs");
impl LocalEngine {
    pub(crate) fn perception_session_cleanup_ready(&self, session: &str) -> bool {
        if !self.capture_artifacts.quiescent(session) { return false; }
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
            EngineRequest::TurnEnded { session_id } => { state.clear_session(session_id); self.capture_artifacts.reset(session_id); },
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
        artifact: None,
        authority_mode: retained.authority_mode,
        coordinate_input: (retained.authority_mode == ObservationAuthorityMode::RetainedElementsOnly).then_some(false),
        annotated: None,
        mark_count: None,
        display_id: None,
        capture_id: retained.id.clone(),
        window_id: source.window_id,
        mime_type: encoded.mime_type,
        data: encoded.data,
        source_bindings: source.source_identity.as_ref().map(|identity| vec![crate::CaptureSourceBinding {
            app: serde_json::json!(&source.app), identity: identity.clone(),
        }]),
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
        window_choice: None,
        other_windows: None,
        windows: None,
        excluded: None,
        app_rules: None,
        background: None,
    }
}
