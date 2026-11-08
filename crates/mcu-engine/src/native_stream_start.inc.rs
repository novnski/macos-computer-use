impl ScreenStream {
    pub(super) fn new(
        first: &ScreenCapture,
        fps: u8,
        control: &RequestControl,
    ) -> Result<Self, EngineError> {
        use block2::RcBlock;
        use objc2::AnyThread;
        use objc2_screen_capture_kit::{
            SCContentFilter, SCShareableContent, SCStream, SCStreamConfiguration,
        };
        capture_checkpoint(control)?;
        let job = CaptureJob::begin(control, target_key(&first.app))?;
        let output: Retained<AnyObject> = unsafe { msg_send![stream_output_class()?, new] };
        let state = std::sync::Arc::new(StreamState {
            frames: Mutex::new(StreamFrames::default()),
            width: first.pixel_width,
            height: first.pixel_height,
            scale: first.pixels_per_point,
        });
        let output_pointer = (&*output as *const AnyObject) as usize;
        stream_outputs()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(output_pointer, std::sync::Arc::downgrade(&state));
        let queue = unsafe {
            dispatch_queue_create(c"dev.novnski.mcu.privacy-stream".as_ptr(), std::ptr::null())
        };
        if queue.is_null() {
            stream_outputs()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .remove(&output_pointer);
            return Err(super::perception::error(
                "recording_stream_unavailable",
                "Stream callback queue unavailable",
            ));
        }
        let queue_pointer = queue as usize;
        let pid = first.app.pid;
        let id = first.window_id;
        let width = first.pixel_width as usize;
        let height = first.pixel_height as usize;
        let expected = first.frame;
        let callback_control = control.clone();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let retained_job = job.clone();
        let retained_output = output.clone();
        unsafe {
            dispatch_retain(queue);
        }
        let retained_queue = StreamQueueKeep(queue_pointer);
        let callback = RcBlock::new(
            move |content: *mut SCShareableContent,
                  native_error: *mut objc2_foundation::NSError| {
                let _retained_native = (&retained_output, &retained_queue, &retained_job);
                let result = (|| {
                    capture_checkpoint(&callback_control)?;
                    if !native_error.is_null() {
                        return Err(sck_error(unsafe { &*native_error }));
                    }
                    if content.is_null() {
                        return Err(EngineError::WindowNotFound);
                    }
                    let content = unsafe { &*content };
                    let window=unsafe{content.windows()}.iter().find(|window|unsafe{window.windowID()}==id&&unsafe{window.owningApplication()}.is_some_and(|owner|unsafe{owner.processID()}==pid)).ok_or(EngineError::WindowNotFound)?;
                    let live = capture_window_bounds(pid, id)?;
                    if !capture_dimensions_match(expected, live) {
                        return Err(super::perception::error(
                            "recording_geometry_changed",
                            "Native stream target changed dimensions",
                        ));
                    }
                    let filter = unsafe {
                        SCContentFilter::initWithDesktopIndependentWindow(
                            SCContentFilter::alloc(),
                            &window,
                        )
                    };
                    let config = unsafe { SCStreamConfiguration::new() };
                    unsafe {
                        config.setWidth(width);
                        config.setHeight(height);
                        config.setShowsCursor(false);
                        config.setCapturesAudio(false);
                        config.setIgnoreShadowsSingleWindow(true);
                        config.setIgnoreGlobalClipSingleWindow(true);
                        config.setShouldBeOpaque(false);
                        let _: () = msg_send![&*config,setPixelFormat:u32::from_be_bytes(*b"BGRA")];
                        let _: () = msg_send![&*config,setQueueDepth:3isize];
                        let _: () = msg_send![&*config,setMinimumFrameInterval:StreamTime{value:1,timescale:i32::from(fps),flags:1,epoch:0}];
                    }
                    let stream: Retained<SCStream> = unsafe {
                        msg_send![SCStream::alloc(),initWithFilter:&*filter,configuration:&*config,delegate:&*(output_pointer as *const AnyObject)]
                    };
                    let mut add_error: *mut AnyObject = std::ptr::null_mut();
                    let added: Bool = unsafe {
                        msg_send![&*stream,addStreamOutput:&*(output_pointer as *const AnyObject),type:0isize,sampleHandlerQueue:queue_pointer as *mut c_void,error:&mut add_error]
                    };
                    if !added.as_bool() {
                        return Err(super::perception::error(
                            "recording_stream_unavailable",
                            "ScreenCaptureKit refused the bounded screen output",
                        ));
                    }
                    Ok(StreamPointer(Retained::into_raw(stream) as usize))
                })();
                // The RAII channel payload releases a late stream whether the receiver closed
                // before send or abandoned an already queued result after cancellation.
                let _ = sender.send(result);
            },
        );
        unsafe {
            SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(true,false,&callback);
        }
        let pointer = match stream_wait(&receiver, control) {
            Ok(pointer) => pointer.take(),
            Err(error) => {
                unsafe {
                    dispatch_release(queue);
                }
                stream_outputs()
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .remove(&output_pointer);
                return Err(error);
            }
        };
        let stream = unsafe { Retained::<AnyObject>::from_raw(pointer as *mut AnyObject) }
            .ok_or_else(|| {
                super::perception::error(
                    "recording_stream_unavailable",
                    "Native stream was not retained",
                )
            })?;
        let result = Self {
            job,
            stream,
            output,
            queue,
            state,
            template: first.clone(),
            interval: Duration::from_secs_f64(1.0 / f64::from(fps.max(1))),
            validated: Mutex::new(None),
        };
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        let completion = RcBlock::new(move |native_error: *mut objc2_foundation::NSError| {
            let outcome = if native_error.is_null() {
                Ok(())
            } else {
                Err(sck_error(unsafe { &*native_error }))
            };
            let _ = sender.send(outcome);
        });
        capture_require_confirmation_before_dispatch()?;
        capture_checkpoint(control)?;
        unsafe {
            let _: () = msg_send![&*result.stream,startCaptureWithCompletionHandler:&*completion];
        }
        let started = stream_wait(&receiver, control);
        capture_record_consent_outcome(&started);
        started?;
        Ok(result)
    }
}
