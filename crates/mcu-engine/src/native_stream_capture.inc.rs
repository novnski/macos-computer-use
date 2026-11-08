include!("native_stream_state.inc.rs");
include!("native_stream_start.inc.rs");
impl ScreenStream {
    pub(super) fn next_frame(
        &self,
        control: &RequestControl,
    ) -> Result<ScreenCapture, EngineError> {
        perception_validate_retained(&self.template, control)?;
        let root = AXUIElement::application(self.template.app.pid);
        root.set_messaging_timeout(0.2)
            .map_err(|error| EngineError::AccessibilityRead(error.to_string()))?;
        let window = capture_window(
            &root,
            self.template.app.pid,
            Some(self.template.window_id),
            control,
        )?;
        let frame = capture_window_frame(&window, control)?;
        if frame != self.template.frame {
            return Err(super::perception::error(
                "recording_geometry_changed",
                "Continuous capture window moved or resized",
            ));
        }
        let scan_started = Instant::now();
        let before = capture_secure_regions(&window, control)?;
        let (sequence, complete) = {
            let frames = self
                .state
                .frames
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (frames.sequence, frames.complete)
        };
        let validated = self
            .validated
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        // ScreenCaptureKit sends no complete frame while the window is static (at most an idle
        // status), and a content change produces a new complete frame within about one interval.
        // - A complete frame delivered after this frame's first scan began lies between both
        //   scans and is fresh.
        // - A never-validated frame delivered earlier (the stream's first frame, or one that
        //   arrived while the writer was busy) is fresh only after a settle period with no newer
        //   pixels since the first scan began.
        // - A validated frame is masked again only while no newer complete frame exists and the
        //   fresh scans equal the geometry validated when it was new.
        // A moved or new field therefore waits for new pixels; none within 2 s fails closed.
        let never_validated =
            |id: u64| validated.as_ref().is_none_or(|(seen, _)| *seen != id);
        let reusable = |id: u64| {
            validated
                .as_ref()
                .is_some_and(|(seen, regions)| *seen == id && *regions == before)
        };
        let started = Instant::now();
        let idle_after = started + (self.interval * 2).max(Duration::from_millis(50));
        let settle_after = started + (self.interval * 3).max(Duration::from_millis(100));
        let deadline = started + Duration::from_secs(2);
        let (mut raw, id, fresh) = loop {
            capture_checkpoint(control)?;
            {
                let frames = self
                    .state
                    .frames
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some(code) = frames.failure {
                    return Err(super::perception::error(
                        code,
                        "Continuous native stream stopped or returned invalid frame metadata",
                    ));
                }
                if let Some(raw) = &frames.latest {
                    let now = Instant::now();
                    if frames.complete != complete
                        || (never_validated(frames.complete)
                            && (raw.source_time.0 >= scan_started || now >= settle_after))
                    {
                        break (raw.clone(), frames.complete, true);
                    }
                    if (frames.sequence != sequence || now >= idle_after)
                        && reusable(frames.complete)
                    {
                        break (raw.clone(), frames.complete, false);
                    }
                }
            }
            if Instant::now() >= deadline {
                return Err(super::perception::error(
                    "recording_frame_timeout",
                    "Continuous stream delivered no fresh complete or idle frame",
                ));
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let after = capture_secure_regions(&window, control)?;
        if before != after || capture_window_frame(&window, control)? != frame {
            return Err(EngineError::CapturePrivacyIncomplete(
                "Secure geometry changed during continuous frame selection".into(),
            ));
        }
        if fresh {
            *self
                .validated
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((id, after.clone()));
        }
        redact_capture_rgba(&mut raw.rgba, raw.width, raw.height, frame, &after)?;
        let mut capture = self.template.clone();
        capture.png = encode_rgba(raw.width, raw.height, &raw.rgba)?;
        capture.redactions = after.len();
        capture.redacted_regions = after;
        capture.capture_engine = "screen_capture_kit_stream".into();
        capture.source_time = Some(raw.source_time);
        perception_validate_capture(&capture, control)?;
        Ok(capture)
    }
}
fn stream_wait<T>(
    receiver: &std::sync::mpsc::Receiver<Result<T, EngineError>>,
    control: &RequestControl,
) -> Result<T, EngineError> {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        capture_checkpoint(control)?;
        if Instant::now() >= deadline {
            return Err(EngineError::CaptureTimeout);
        }
        match receiver.recv_timeout(Duration::from_millis(10)) {
            Ok(result) => return result,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(_) => {
                return Err(super::perception::error(
                    "recording_stream_unavailable",
                    "Native stream completion disappeared",
                ));
            }
        }
    }
}
impl Drop for ScreenStream {
    fn drop(&mut self) {
        let job = self.job.clone();
        let completion = block2::RcBlock::new(move |_: *mut objc2_foundation::NSError| {
            let _job = &job;
        });
        unsafe {
            let _: () = msg_send![&*self.stream,stopCaptureWithCompletionHandler:&*completion];
        }
        stream_outputs()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&((&*self.output as *const AnyObject) as usize));
        {
            let mut frames = self
                .state
                .frames
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            frames.latest = None;
        }
        unsafe {
            dispatch_release(self.queue);
        }
    }
}
