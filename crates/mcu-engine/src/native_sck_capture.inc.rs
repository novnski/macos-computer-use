    #[derive(Clone)]
    struct RawCapture {
        width: u32,
        height: u32,
        pixels_per_point: f64,
        rgba: Vec<u8>,
        source_time:(Instant,String),
    }

    fn capture_bounds_compatible(
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        right: CGRect,
    ) -> bool {
        // Stable translucent windows can make public CGWindow bounds describe the visible shape a
        // few points inside SCWindow's full frame. The PID/window ID remain exact.
        const COMPOSITOR_BOUNDS_TOLERANCE: f64 = 4.0;
        (x - right.origin.x).abs() <= COMPOSITOR_BOUNDS_TOLERANCE
            && (y - right.origin.y).abs() <= COMPOSITOR_BOUNDS_TOLERANCE
            && (width - right.size.width).abs() <= COMPOSITOR_BOUNDS_TOLERANCE
            && (height - right.size.height).abs() <= COMPOSITOR_BOUNDS_TOLERANCE
    }

    fn sck_window_rgba(
        pid: i32,
        target_key:Option<String>,
        window_id: CGWindowID,
        expected_bounds: CGRect,
        control: &RequestControl,
    ) -> Result<RawCapture, EngineError> {
        sck_window_rgba_with_implicit_guard(pid, target_key, window_id, expected_bounds, control, None)
    }

    fn sck_window_rgba_with_implicit_guard(
        pid: i32,
        target_key: Option<String>,
        window_id: CGWindowID,
        expected_bounds: CGRect,
        control: &RequestControl,
        implicit_started: Option<u64>,
    ) -> Result<RawCapture, EngineError> {
        capture_checkpoint(control)?;
        use block2::RcBlock;
        use objc2::AnyThread;
        use objc2_screen_capture_kit::{
            SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
        };
        let diagnostic = case35_capture_diagnostic_enabled(target_key.as_deref(), control)
            .then(|| std::sync::Arc::new(Mutex::new(None::<serde_json::Value>)));
        let callback_diagnostic = diagnostic.clone();
        let capture_job=CaptureJob::begin(control,target_key)?;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let callback_control = control.clone();
        let deadline = Instant::now() + Duration::from_secs(8);
        let callback = RcBlock::new(move |content_ptr: *mut SCShareableContent,
                                          error_ptr: *mut objc2_foundation::NSError| {
            let _native_job=&capture_job;
            if let Err(error) = capture_checkpoint(&callback_control) {
                let _ = sender.send(Err(error));
                return;
            }
            if Instant::now() >= deadline {
                let _ = sender.send(Err(EngineError::CaptureTimeout));
                return;
            }
            if !error_ptr.is_null() {
                // SAFETY: ScreenCaptureKit keeps callback arguments live for this invocation.
                let error = unsafe { &*error_ptr };
                let _ = sender.send(Err(sck_error(error)));
                return;
            }
            if content_ptr.is_null() {
                let _ = sender.send(Err(EngineError::Capture("ScreenCaptureKit returned no shareable content".into())));
                return;
            }
            // SAFETY: The callback owns the shareable content for its duration; the filter is
            // retained by ScreenCaptureKit for the subsequent asynchronous screenshot call.
            let content = unsafe { &*content_ptr };
            let Some(window) = (unsafe { content.windows() })
                .iter()
                .find(|candidate| unsafe { candidate.windowID() } == window_id)
            else {
                if let Some(slot) = &callback_diagnostic {
                    *slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(serde_json::json!({
                        "stage":"sck_window_missing", "selectedCGWindowId":window_id,
                        "sckOwnerInventory":"not_collected",
                    }));
                }
                let _ = sender.send(Err(EngineError::WindowNotFound));
                return;
            };
            if unsafe { window.owningApplication() }.is_none_or(|app| unsafe { app.processID() } != pid) {
                if let Some(slot) = &callback_diagnostic {
                    *slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(serde_json::json!({
                        "stage":"sck_owner_mismatch", "selectedCGWindowId":window_id, "ownerMatches":false,
                    }));
                }
                let _ = sender.send(Err(EngineError::WindowNotFound));
                return;
            }
            let filter = unsafe {
                SCContentFilter::initWithDesktopIndependentWindow(SCContentFilter::alloc(), &window)
            };
            let scale = unsafe { filter.pointPixelScale() } as f64;
            let frame = unsafe { window.frame() };
            // Bind dispatch to both a fresh Quartz row and SCK's snapshot. SCShareableContent can
            // briefly retain an old frame after a real WindowServer resize, so either mismatch
            // is sufficient to refuse before pixels are requested.
            let live_bounds = match capture_window_bounds(pid, window_id) {
                Ok(value) => value,
                Err(error) => {
                    if matches!(&error, EngineError::WindowNotFound)
                        && let Some(slot) = &callback_diagnostic
                    {
                        *slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(serde_json::json!({
                            "stage":"sck_cg_revalidation_missing", "selectedCGWindowId":window_id,
                        }));
                    }
                    let _ = sender.send(Err(error));
                    return;
                }
            };
            let live_compatible = capture_bounds_compatible(
                live_bounds.origin.x,
                live_bounds.origin.y,
                live_bounds.size.width,
                live_bounds.size.height,
                expected_bounds,
            );
            let snapshot_compatible = capture_bounds_compatible(
                frame.origin.x,
                frame.origin.y,
                frame.size.width,
                frame.size.height,
                expected_bounds,
            );
            if !live_compatible || !snapshot_compatible {
                let _ = sender.send(Err(EngineError::CapturePrivacyIncomplete(format!(
                    "ScreenCaptureKit window geometry changed; live_ok={live_compatible}; snapshot_ok={snapshot_compatible}; live={}; snapshot={}",
                    capture_bounds_delta(live_bounds.origin.x, live_bounds.origin.y, live_bounds.size.width, live_bounds.size.height, expected_bounds),
                    capture_bounds_delta(frame.origin.x, frame.origin.y, frame.size.width, frame.size.height, expected_bounds),
                ))));
                return;
            }
            if !scale.is_finite() || scale <= 0.0 || !frame.size.width.is_finite()
                || !frame.size.height.is_finite() || frame.size.width <= 0.0 || frame.size.height <= 0.0 {
                let _ = sender.send(Err(EngineError::Capture("invalid ScreenCaptureKit geometry".into())));
                return;
            }
            let width = (frame.size.width * scale).round().max(1.0) as usize;
            let height = (frame.size.height * scale).round().max(1.0) as usize;
            if width > 16_384 || height > 16_384 || width.saturating_mul(height) > 32_000_000 {
                let _ = sender.send(Err(EngineError::Capture("window exceeds capture pixel limit".into())));
                return;
            }
            let configuration = unsafe { SCStreamConfiguration::new() };
            unsafe {
                configuration.setWidth(width);
                configuration.setHeight(height);
                configuration.setShowsCursor(false);
                configuration.setCapturesAudio(false);
                configuration.setIgnoreShadowsSingleWindow(true);
                configuration.setShouldBeOpaque(false);
                // AX regions describe the entire window, including any part off display.
                configuration.setIgnoreGlobalClipSingleWindow(true);
            }
            let retained_filter = filter.clone();
            let retained_configuration = configuration.clone();
            let image_control = callback_control.clone();
            let image_sender = sender.clone();
            let image_job=capture_job.clone();
            let screenshot_callback = RcBlock::new(move |image_ptr: *mut objc2_core_graphics::CGImage,
                                                        error_ptr: *mut objc2_foundation::NSError| {
                // Keep the content filter and configuration alive through completion.
                let _keep_alive = (&retained_filter, &retained_configuration, &image_job);
                let result = if let Err(error) = capture_checkpoint(&image_control) {
                    Err(error)
                } else if Instant::now() >= deadline {
                    Err(EngineError::CaptureTimeout)
                } else if !error_ptr.is_null() {
                    Err(sck_error(unsafe { &*error_ptr }))
                } else if image_ptr.is_null() {
                    Err(EngineError::Capture("ScreenCaptureKit returned no image".into()))
                } else {
                    // SAFETY: the image is borrowed for this callback. CGImageRef does not release it.
                    let image = unsafe { <core_graphics::image::CGImageRef as foreign_types::ForeignTypeRef>::from_ptr(image_ptr.cast()) };
                    cg_image_rgba(&image.to_owned(), scale, width, height).and_then(|raw| {
                        capture_checkpoint(&image_control)?;
                        if Instant::now() >= deadline { return Err(EngineError::CaptureTimeout); }
                        Ok(raw)
                    })
                };
                let _ = image_sender.send(result);
            });
            // Ownership enumeration and filter setup can outlive the callback's first
            // checkpoint. Recheck at the actual dispatch boundary, before SCK can capture
            // pixels or show a first-capture confirmation for a now-cancelled request.
            if let Err(error) = capture_checkpoint(&callback_control) {
                let _ = sender.send(Err(error));
                return;
            }
            if Instant::now() >= deadline {
                let _ = sender.send(Err(EngineError::CaptureTimeout));
                return;
            }
            if let Some(started) = implicit_started
                && let Err(error) = implicit_observe_require_visible(pid, started, &callback_control)
            {
                let _ = sender.send(Err(error));
                return;
            }
            unsafe {
                SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                    &filter, &configuration, Some(&screenshot_callback),
                );
            }
        });
        unsafe {
            SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
                true, false, &callback,
            );
        }
        loop {
            capture_checkpoint(control)?;
            if Instant::now() >= deadline {
                return Err(EngineError::CaptureTimeout);
            }
            match receiver.recv_timeout(Duration::from_millis(25)) {
                Ok(result) => {
                    capture_checkpoint(control)?;
                    if Instant::now() >= deadline { return Err(EngineError::CaptureTimeout); }
                    if matches!(&result, Err(EngineError::WindowNotFound))
                        && let Some(slot) = &diagnostic
                        && let Some(value) = slot.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take()
                    {
                        case35_capture_diagnostic_store(value);
                    }
                    return result;
                },
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(EngineError::Capture("ScreenCaptureKit callback ended without a result".into()));
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }

    fn sck_error(error: &objc2_foundation::NSError) -> EngineError {
        // Only the documented domain/code establishes user refusal. Do not surface descriptions,
        // which can contain user-controlled window or app text.
        if error.domain().to_string() == unsafe { objc2_screen_capture_kit::SCStreamErrorDomain }.to_string()
            && error.code() == objc2_screen_capture_kit::SCStreamErrorCode::UserDeclined.0
        {
            EngineError::ScreenRecordingConsentRequired
        } else {
            EngineError::Capture(format!("ScreenCaptureKit error code {}", error.code()))
        }
    }

    fn cg_image_rgba(
        image: &core_graphics::image::CGImage,
        scale: f64,
        expected_width: usize,
        expected_height: usize,
    ) -> Result<RawCapture, EngineError> {
        let source_time=(Instant::now(),chrono::Utc::now().to_rfc3339());
        let width = image.width();
        let height = image.height();
        if width == 0 || height == 0 || width > 16_384 || height > 16_384
            || width != expected_width || height != expected_height
            || width.saturating_mul(height) > 32_000_000
            || image.bits_per_component() != 8 || image.bits_per_pixel() != 32
        {
            return Err(EngineError::Capture("unsupported ScreenCaptureKit image geometry".into()));
        }
        // Normalize colour/byte order explicitly rather than assuming SCK's source is BGRA.
        let space = core_graphics::color_space::CGColorSpace::create_device_rgb();
        let mut context = core_graphics::context::CGContext::create_bitmap_context(
            None, width, height, 8, width * 4, &space,
            core_graphics::base::kCGImageAlphaPremultipliedLast | core_graphics::base::kCGBitmapByteOrder32Big,
        );
        context.draw_image(CGRect::new(&CGPoint::new(0.0, 0.0), &CGSize::new(width as f64, height as f64)), image);
        let mut rgba = context.data().to_vec();
        // CoreGraphics bitmap contexts require premultiplied alpha, while PNG stores straight
        // colour channels. Without this conversion translucent native content darkens twice
        // when a client decodes/composites it. Erase hidden RGB for fully transparent pixels.
        for pixel in rgba.as_chunks_mut::<4>().0.iter_mut() {
            let alpha = u16::from(pixel[3]);
            if alpha == 0 {
                pixel[..3].fill(0);
            } else if alpha < 255 {
                for channel in &mut pixel[..3] {
                    *channel = ((u16::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
                }
            }
        }
        Ok(RawCapture {
            width: width as u32,
            height: height as u32,
            pixels_per_point: scale,
            rgba,
            source_time,
        })
    }
