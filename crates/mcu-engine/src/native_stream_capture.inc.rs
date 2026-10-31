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
        let before = capture_secure_regions(&window, control)?;
        let sequence = self
            .state
            .frames
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .sequence;
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut raw = loop {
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
                if frames.sequence != sequence {
                    if let Some(raw) = &frames.latest {
                        break raw.clone();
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
