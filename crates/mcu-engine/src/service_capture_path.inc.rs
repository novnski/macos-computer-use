impl LocalEngine {
    pub(crate) fn is_capture_only_authority(
        &self,
        id: &str,
        control: &RequestControl,
    ) -> Result<bool, EngineError> {
        let stored = self.observation_store().get_for_pixel(id, control.session_id())?;
        self.require_operator(control, &stored.app)?;
        Ok(stored.authority_kind == ObservationAuthorityKind::Capture)
    }
    pub(crate) fn resolve_capture_path(
        &self,
        observation_id: &str,
        points: &[PointerPoint],
        control: &RequestControl,
    ) -> Result<Option<Vec<PointerPoint>>, EngineError> {
        let stored = self.observation_store().get_for_pixel(observation_id, control.session_id())?;
        if stored.authority_kind == ObservationAuthorityKind::Observation {
            return Ok(None);
        }
        let visual_id = stored.authority_family.as_str();
        let authority = self
            .perception
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .visual
            .get(visual_id)
            .filter(|value| value.owner == control.session_id())
            .cloned();
        let Some(authority) = authority else { return Err(EngineError::StaleObservation); };
        let capture_space = stored.capture_space;
        let Some((width, height)) = capture_space else {
            return Err(EngineError::StaleObservation);
        };
        if !(2..=20).contains(&points.len()) {
            return Err(EngineError::InvalidDragPath(
                "A screenshot path needs2–20 points".into(),
            ));
        }
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        #[cfg(target_os = "macos")]
        native::perception_validate_capture(&authority.capture, control)?;
        let frame = authority.capture.frame;
        let mut mapped = Vec::with_capacity(points.len());
        for point in points {
            control.check_before_dispatch()?;
            if !point.x.is_finite()
                || !point.y.is_finite()
                || point.x < 0.0
                || point.y < 0.0
                || point.x >= f64::from(width)
                || point.y >= f64::from(height)
            {
                return Err(perception::error(
                    "outside_app_window",
                    "A path point lies outside the returned screenshot",
                ));
            }
            mapped.push(PointerPoint {
                x: frame.x + point.x * frame.width / f64::from(width),
                y: frame.y + point.y * frame.height / f64::from(height),
            });
        }
        for segment in mapped.windows(2) {
            control.check_before_dispatch()?;
            if authority
                .capture
                .redacted_regions
                .iter()
                .any(|mask| capture_segment_intersects(segment[0], segment[1], *mask))
            {
                return Err(EngineError::SecureField);
            }
        }
        Ok(Some(mapped))
    }
}
fn capture_segment_intersects(a: PointerPoint, b: PointerPoint, rect: ElementFrame) -> bool {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let mut enter = 0.0f64;
    let mut leave = 1.0f64;
    for (direction, distance) in [
        (-dx, a.x - rect.x),
        (dx, rect.x + rect.width - a.x),
        (-dy, a.y - rect.y),
        (dy, rect.y + rect.height - a.y),
    ] {
        if direction == 0.0 {
            if distance < 0.0 {
                return false;
            }
        } else {
            let crossing = distance / direction;
            if direction < 0.0 {
                enter = enter.max(crossing);
            } else {
                leave = leave.min(crossing);
            }
            if enter > leave {
                return false;
            }
        }
    }
    true
}
