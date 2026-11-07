/// Active doctor only. The filter excludes every shareable window, so no user-window pixels are
/// captured; macOS 27 refuses an empty included list with -3811 (internal error), which is why this
/// does not select "no windows" instead. Only native image dimensions are inspected. This is not an approval or screenshot tool.
pub(super) fn capture_probe(
    control: &RequestControl,
) -> Result<super::CaptureProbeResult, EngineError> {
    use block2::RcBlock;
    use objc2::AnyThread;
    use objc2_screen_capture_kit::{
        SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration,
    };
    let grants = permissions_with_confirmation();
    let refused = |outcome: &str| super::CaptureProbeResult {
        detail: None,
        pixel_width: None,
        pixel_height: None,
        capture_attempted: false,
        usable: false,
        outcome: outcome.into(),
        confirmation: grants.screen_capture,
    };
    if !grants.screen_recording {
        return Ok(refused("screen_recording_not_allowed"));
    }
    if capture_require_confirmation_status(grants.screen_capture).is_err() {
        return Ok(refused("screen_recording_consent_required"));
    }
    control.check_before_dispatch()?;
    let job = CaptureJob::begin(control, None)?;
    let attempted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let callback_attempted = attempted.clone();
    let geometry = std::sync::Arc::new(Mutex::new(None));
    let image_geometry = geometry.clone();
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let callback_control = control.clone();
    let callback = RcBlock::new(
        move |content: *mut SCShareableContent, native_error: *mut objc2_foundation::NSError| {
            let result = (|| {
                let _job = &job;
                capture_checkpoint(&callback_control)?;
                if !native_error.is_null() {
                    return Err(sck_error(unsafe { &*native_error }));
                }
                if content.is_null() {
                    return Err(EngineError::Capture(
                        "Shareable display metadata unavailable".into(),
                    ));
                }
                let content = unsafe { &*content };
                let display = unsafe { content.displays() }
                    .firstObject()
                    .ok_or(EngineError::WindowNotFound)?;
                let windows = unsafe { content.windows() };
                let filter = unsafe {
                    SCContentFilter::initWithDisplay_excludingWindows(
                        SCContentFilter::alloc(),
                        &display,
                        &windows,
                    )
                };
                let configuration = unsafe { SCStreamConfiguration::new() };
                unsafe {
                    configuration.setWidth(2);
                    configuration.setHeight(2);
                    configuration.setShowsCursor(false);
                    configuration.setCapturesAudio(false);
                }
                let retained_filter = filter.clone();
                let retained_configuration = configuration.clone();
                let image_control = callback_control.clone();
                let image_job = job.clone();
                let image_sender = sender.clone();
                let image_geometry = image_geometry.clone();
                let completion = RcBlock::new(
                    move |image: *mut objc2_core_graphics::CGImage,
                          native_error: *mut objc2_foundation::NSError| {
                        let _native = (&image_job, &retained_filter, &retained_configuration);
                        let result = (|| {
                            capture_checkpoint(&image_control)?;
                            if !native_error.is_null() {
                                return Err(sck_error(unsafe { &*native_error }));
                            }
                            if image.is_null() {
                                return Err(EngineError::Capture(
                                    "ScreenCaptureKit returned no probe image".into(),
                                ));
                            }
                            let image = unsafe {
                                <core_graphics::image::CGImageRef as foreign_types::ForeignTypeRef>::from_ptr(image.cast())
                            };
                            *image_geometry
                                .lock()
                                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                                Some((image.width(), image.height()));
                            if image.width() != 2 || image.height() != 2 {
                                return Err(EngineError::Capture(
                                    "ScreenCaptureKit probe geometry differs from2x2".into(),
                                ));
                            }
                            Ok(())
                        })();
                        let _ = image_sender.send(result);
                    },
                );
                capture_require_confirmation_before_dispatch()?;
                capture_checkpoint(&callback_control)?;
                callback_attempted.store(true, std::sync::atomic::Ordering::Release);
                unsafe {
                    SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
                        &filter,
                        &configuration,
                        Some(&completion),
                    );
                }
                Ok(())
            })();
            if let Err(error) = result {
                let _ = sender.send(Err(error));
            }
        },
    );
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(true,true,&callback);
    }
    let result = stream_wait(&receiver, control);
    let capture_attempted = attempted.load(std::sync::atomic::Ordering::Acquire);
    if capture_attempted {
        capture_record_consent_outcome(&result);
    }
    control.check_before_dispatch()?;
    let usable = result.is_ok() && capture_require_confirmation_answer().is_ok();
    let detail = result.as_ref().err().map(|error| match error {
        EngineError::Capture(message) => message.clone(),
        _ => error.code().into(),
    });
    let dimensions = *geometry
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    Ok(super::CaptureProbeResult {
        detail,
        pixel_width: dimensions.map(|value| value.0),
        pixel_height: dimensions.map(|value| value.1),
        capture_attempted,
        usable,
        outcome: if usable {
            "capture_succeeded_system_confirmation_unverified".into()
        } else {
            result.err().map_or_else(
                || "screen_recording_consent_required".into(),
                |error| error.code().into(),
            )
        },
        confirmation: capture_consent_snapshot(),
    })
}
