impl LocalEngine {
    fn guarded_capture_probe(
        &self,
        control: &RequestControl,
    ) -> Result<CaptureProbeResult, EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        #[cfg(target_os = "macos")]
        {
            let result = native::capture_probe(control)?;
            self.operator.require_allowed(control.session_id(), None)?;
            control.check_before_dispatch()?;
            Ok(result)
        }
        #[cfg(not(target_os = "macos"))]
        {
            Err(EngineError::UnsupportedPlatform)
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn guarded_perceive_display(
        &self,
        _capture: DisplayCaptureOptions,
        _image: ImageOptions,
        _control: &RequestControl,
    ) -> Result<PerceptionImage, EngineError> {
        Err(EngineError::UnsupportedPlatform)
    }
    #[cfg(target_os = "macos")]
    fn guarded_perceive_display(
        &self,
        options: DisplayCaptureOptions,
        image: ImageOptions,
        control: &RequestControl,
    ) -> Result<PerceptionImage, EngineError> {
        image.validate()?;
        let capture = Arc::new(self.guarded_display_capture(options, control)?);
        if capture.png.len() > 128 * 1024 * 1024 {
            return Err(perception::error(
                "capture_budget_exceeded",
                "Full-density display source exceeds retained perception budget",
            ));
        }
        let captured_at = chrono::Utc::now().to_rfc3339();
        let created = Instant::now();
        let (width, height) = image.size(capture.pixel_width, capture.pixel_height);
        let crop = ElementFrame {
            x: 0.0,
            y: 0.0,
            width: f64::from(capture.pixel_width),
            height: f64::from(capture.pixel_height),
        };
        let encoded = perception_native::encode(
            &capture.png,
            capture.pixel_width,
            capture.pixel_height,
            crop,
            &image,
            None,
            capture.display.frame,
            control,
        )?;
        self.validate_retained_display(&capture, control)?;
        let retained = perception_state::RetainedDisplay {
            capture,
            id: Uuid::new_v4().to_string(),
            captured_at,
            created,
            returned_width: width,
            returned_height: height,
            acted: false,
        };
        let result = perception_display_image(&retained, crop, encoded);
        let mut state = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.retained.remove(control.session_id());
        state
            .retained_display
            .insert(control.session_id().into(), retained);
        state.prune();
        Ok(result)
    }
    #[cfg(target_os = "macos")]
    fn validate_retained_display(
        &self,
        capture: &DisplayCapture,
        control: &RequestControl,
    ) -> Result<(), EngineError> {
        self.operator.require_allowed(control.session_id(), None)?;
        let grants = native::permissions_with_confirmation();
        if !grants.accessibility {
            return Err(EngineError::AccessibilityNotAllowed);
        }
        if !grants.screen_recording {
            return Err(EngineError::ScreenRecordingNotAllowed);
        }
        if grants.screen_capture.unresolved {
            return Err(EngineError::ScreenRecordingConsentRequired);
        }
        for window in &capture.windows {
            if window.source_identity.as_ref().is_none_or(|identity| crate::process_owner_identity(window.app.pid).ok().as_ref() != Some(identity)) {
                return Err(perception::error("capture_target_unavailable", "Display source process identity changed"));
            }
            self.require_operator(control, &window.app)?;
            native::recording_publication_allowed(&window.app, control)?;
        }
        control.check_before_dispatch()
    }
    #[cfg(target_os = "macos")]
    fn guarded_display_zoom(
        &self,
        options: ZoomOptions,
        control: &RequestControl,
    ) -> Result<PerceptionImage, EngineError> {
        let retained = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .retained_display
            .get(control.session_id())
            .cloned()
            .ok_or_else(|| {
                perception::error(
                    "no_capture",
                    "No retained display image belongs to this session",
                )
            })?;
        if options.window_id.is_some() {
            return Err(perception::error(
                "capture_mismatch",
                "The retained screenshot shows a display, not a window",
            ));
        }
        if let Err(error) = self.validate_retained_display(&retained.capture, control) {
            self.perception
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clear_session(control.session_id());
            return Err(error);
        }
        let capture = &retained.capture;
        let (width, height) = options
            .image_size
            .map(|size| (size.width, size.height))
            .unwrap_or((retained.returned_width, retained.returned_height));
        let crop = perception_state::pixel_crop(
            capture.display.frame,
            capture.pixel_width,
            capture.pixel_height,
            options.region,
            options.image_region,
            width,
            height,
        )?;
        let encoded = perception_native::encode(
            &capture.png,
            capture.pixel_width,
            capture.pixel_height,
            crop,
            &options.image,
            None,
            capture.display.frame,
            control,
        )?;
        self.validate_retained_display(capture, control)?;
        Ok(perception_display_image(&retained, crop, encoded))
    }
}
#[cfg(target_os = "macos")]
fn perception_display_image(
    retained: &perception_state::RetainedDisplay,
    crop: ElementFrame,
    encoded: perception_native::Encoded,
) -> PerceptionImage {
    let source = &retained.capture;
    let bounds = source.display.frame;
    let points =
        perception_state::screen_rect(bounds, source.pixel_width, source.pixel_height, crop);
    let all = source
        .windows
        .iter()
        .flat_map(|window| window.redacted_regions.iter().copied())
        .collect::<Vec<_>>();
    let inside = perception::regions_in(&all, points);
    PerceptionImage {
        artifact: None,
        authority_mode: ObservationAuthorityMode::Standard,
        coordinate_input: None,
        annotated: None,
        mark_count: None,
        capture_id: retained.id.clone(),
        display_id: Some(source.display.display_id),
        window_id: 0,
        mime_type: encoded.mime_type,
        data: encoded.data,
        source_bindings: source.windows.iter().map(|window| window.source_identity.as_ref().map(|identity| crate::CaptureSourceBinding {
            app: serde_json::json!(&window.app), identity: identity.clone(),
        })).collect(),
        pixel_width: encoded.width,
        pixel_height: encoded.height,
        source_pixel_width: source.pixel_width,
        source_pixel_height: source.pixel_height,
        bounds,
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
        windows: Some(
            source
                .windows
                .iter()
                .map(|window| perception::DisplayImageWindow {
                    window_id: window.window_id,
                    pid: window.app.pid,
                    app: window.app.name.clone(),
                    bundle_id: window.app.bundle_id.clone(),
                    bounds: window.frame,
                    layer: 0,
                })
                .collect(),
        ),
        excluded: Some(perception::DisplayExcluded {
            windows: source.excluded_windows,
            apps: source.excluded_apps,
            never_capture: source.excluded_never_capture,
            not_requested: source.not_requested,
        }),
        app_rules: Some("off".into()),
        background: Some(source.background.clone()),
    }
}
