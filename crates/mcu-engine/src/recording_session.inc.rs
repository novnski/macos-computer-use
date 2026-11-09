include!("recording_start.inc.rs");
fn run(
    engine: &LocalEngine,
    entry: &Entry,
    options: &RecordingOptions,
    output: &files::Output,
    owner: Owner,
    first: crate::ScreenCapture,
) -> Result<(), EngineError> {
    let initial_stop = *entry.stop.lock().unwrap();
    if owner.exited() || initial_stop.is_some() {
        let mut status = entry.status.lock().unwrap();
        status.state = "cancelled".into();
        status.stop_reason = Some(if owner.exited() {
            "owner_exited"
        } else {
            initial_stop.unwrap()
        }.into());
        return Ok(());
    }
    let _policy_pin = crate::native::policy_recording_pin(&entry.owner);
    let mut writer = native::Writer::new(
        &output.partial,
        first.pixel_width,
        first.pixel_height,
        options.fps,
    )?;
    let target = CaptureOptions {
        target: AppTarget::Pid { pid: first.app.pid },
        window_id: Some(first.window_id),
    };
    let app = first.app.clone();
    let stream = if options.engine != "sampled_asset_writer" && options.fps > 5 {
        Some(crate::native::ScreenStream::new(
            &first,
            options.fps,
            &entry.control,
        )?)
    } else {
        None
    };
    let started = Instant::now();
    let mut record_control = entry.control.clone();
    record_control.deadline =
        Some(started + Duration::from_millis(entry.status.lock().unwrap().max_duration_ms));
    let mut frame = if stream.is_some() { None } else { Some(first) };
    let mut slots = 0;
    let mut previous_redactions = 0;
    let reason = 'recording: loop {
        test_barrier::wait(entry, slots)?;
        if let Some(reason) = *entry.stop.lock().unwrap() {
            break reason;
        }
        if owner.exited() {
            break "owner_exited";
        }
        if record_control
            .remaining()
            .is_some_and(|remaining| remaining.is_zero())
        {
            break "max_duration";
        }
        let captured = match frame.take() {
            Some(value) => Ok(value),
            None => objc2::rc::autoreleasepool(|_| {
                if let Some(stream) = &stream {
                    engine.require_operator(&record_control, &app)?;
                    let capture = stream.next_frame(&record_control)?;
                    engine.require_operator(&record_control, &app)?;
                    Ok(capture)
                } else {
                    engine.guarded_capture(target.clone(), &record_control)
                }
            }),
        };
        let capture = match captured {
            Ok(value) => value,
            Err(error) => {
                if entry.operator_stop.load(std::sync::atomic::Ordering::Acquire)
                    && operator_stop_interruption(&error) {
                    continue;
                }
                if !control_interruption(&error) {
                    return Err(error);
                }
                if entry.stop.lock().unwrap().is_some() {
                    continue;
                }
                if record_control
                    .remaining()
                    .is_some_and(|remaining| remaining.is_zero())
                {
                    break "max_duration";
                }
                return Err(error);
            }
        };
        if capture.app.pid != app.pid
            || capture.app.bundle_id != app.bundle_id
            || capture.app.name != app.name
            || capture.pixel_width != writer_width(entry)
            || capture.pixel_height != entry.status.lock().unwrap().pixel_height
        {
            return Err(failure(
                "recording_geometry_changed",
                "Target identity or pixel dimensions changed; output was discarded",
            ));
        }
        if entry.stop.lock().unwrap().is_some() || owner.exited() {
            continue;
        }
        let target_slot = if stream.is_some() {
            (started.elapsed().as_secs_f64() * f64::from(options.fps)).floor() as u64
        } else {
            slots
        };
        while slots > 0 && slots < target_slot {
            // A held frame is already redacted; reuse it to retain wall-clock duration while
            // native/privacy work drops incoming frames. Never duplicate an unvalidated buffer.
            if entry.stop.lock().unwrap().is_some() || owner.exited() {
                break;
            }
            if let Err(error) = engine.require_operator(&record_control, &app) {
                if entry.operator_stop.load(std::sync::atomic::Ordering::Acquire)
                    && operator_stop_interruption(&error) { break; }
                return Err(error);
            }
            if let Err(error) = writer.repeat_last(slots, &record_control) {
                if control_interruption(&error) {
                    if entry.stop.lock().unwrap().is_some() {
                        break;
                    }
                    if record_control
                        .remaining()
                        .is_some_and(|remaining| remaining.is_zero())
                    {
                        break 'recording "max_duration";
                    }
                }
                return Err(error);
            }
            slots += 1;
            let mut status = entry.status.lock().unwrap();
            status.frames = slots;
            status.redacted_frames += u64::from(previous_redactions > 0);
            status.max_redactions = status.max_redactions.max(previous_redactions);
            status.duration_seconds = slots as f64 / f64::from(options.fps);
        }
        if entry.stop.lock().unwrap().is_some() || owner.exited() {
            continue;
        }
        if let Err(error) =
            objc2::rc::autoreleasepool(|_| writer.append(&capture.png, slots, &record_control))
        {
            if control_interruption(&error) {
                if entry.stop.lock().unwrap().is_some() {
                    continue;
                }
                if record_control
                    .remaining()
                    .is_some_and(|remaining| remaining.is_zero())
                {
                    break "max_duration";
                }
            }
            return Err(error);
        }
        slots += 1;
        previous_redactions = capture.redactions;
        output.make_private()?;
        let current_bytes = output.bytes();
        {
            let mut status = entry.status.lock().unwrap();
            status.state = "recording".into();
            status.frames = slots;
            status.redacted_frames += u64::from(capture.redactions > 0);
            status.max_redactions = status.max_redactions.max(capture.redactions);
            status.bytes = current_bytes;
            status.duration_seconds = slots as f64 / f64::from(options.fps);
            if slots == 1 {
                engine.presentation.recording(&status, &entry.owner);
            }
        }
        if output.bytes() >= options.max_bytes {
            break "max_bytes";
        }
        let next = started + Duration::from_secs_f64(slots as f64 / f64::from(options.fps));
        while Instant::now() < next {
            if entry.stop.lock().unwrap().is_some() || owner.exited() {
                break;
            }
            std::thread::sleep(
                next.saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(10)),
            );
        }
    };
    if reason == "operator_paused" {
        return Err(EngineError::OperatorPaused);
    }
    {
        let mut status = entry.status.lock().unwrap();
        status.state = "finishing".into();
        status.stop_reason = Some(reason.into());
    }
    if matches!(
        reason,
        "session_disconnected" | "owner_exited" | "start_cancelled" | "start_timeout"
    ) {
        // Owner loss has no caller to receive an artifact. Cancel and unlink partial media.
        drop(writer);
        entry.status.lock().unwrap().state = "cancelled".into();
        return Ok(());
    }
    if slots == 0 {
        return Err(failure(
            "recording_no_frames",
            "No privacy-validated frame reached the encoder",
        ));
    }
    if stream.is_some() && !entry.operator_stop.load(std::sync::atomic::Ordering::Acquire) {
        let elapsed_ms = (started.elapsed().as_millis() as u64)
            .min(entry.status.lock().unwrap().max_duration_ms);
        let target_slots = (elapsed_ms * u64::from(options.fps))
            .div_ceil(1000)
            .max(slots);
        let hold_control =
            RequestControl::with_timeout_for_session(Duration::from_secs(3), entry.owner.clone());
        let padded = (|| -> Result<(), EngineError> {
            engine.require_operator(&hold_control, &app)?;
            crate::native::recording_publication_allowed(&app, &hold_control)?;
            while slots < target_slots {
                if entry.operator_stop.load(std::sync::atomic::Ordering::Acquire) { break; }
                engine.require_operator(&hold_control, &app)?;
                writer.repeat_last(slots, &hold_control)?;
                slots += 1;
                let mut status = entry.status.lock().unwrap();
                status.frames = slots;
                status.redacted_frames += u64::from(previous_redactions > 0);
                status.duration_seconds = slots as f64 / f64::from(options.fps);
            }
            Ok(())
        })();
        if let Err(error) = padded
            && !(entry.operator_stop.load(std::sync::atomic::Ordering::Acquire)
                && operator_stop_interruption(&error)) {
            return Err(error);
        }
    }
    writer.finish(slots)?;
    let bytes = output.flush(options.max_bytes)?;
    // Disconnect/start cancellation is admitted under the same mutex as publication. Flush and
    // other slow preparation happen first; once this fence is acquired the final check and link
    // form one commit relative to those session cancellation requests.
    let stop = entry.stop.lock().unwrap();
    if owner.exited()
        || matches!(
            *stop,
            Some("session_disconnected" | "start_cancelled" | "start_timeout")
        )
    {
        let mut status = entry.status.lock().unwrap();
        status.state = "cancelled".into();
        status.stop_reason = Some(
            if owner.exited() {
                "owner_exited"
            } else {
                stop.unwrap()
            }
            .into(),
        );
        return Ok(());
    }
    // Finalized frames were already privacy masked. Refresh only publication authority here.
    let publish_control =
        RequestControl::with_timeout_for_session(Duration::from_secs(2), entry.owner.clone());
    let target_key = crate::native::target_key(&app);
    engine.operator.with_recording_publication(
        &entry.owner, target_key.as_deref(),
        entry.operator_stop.load(std::sync::atomic::Ordering::Acquire), || Ok(()),
    )?;
    crate::native::recording_publication_allowed(&app, &publish_control)?;
    if owner.exited() {
        let mut status = entry.status.lock().unwrap();
        status.state = "cancelled".into();
        status.stop_reason = Some("owner_exited".into());
        return Ok(());
    }
    // Native validation can block while an operator changes Pause/Stop All/Target authority.
    // Observe that authority again at the final publication boundary under the stop fence.
    publish_control.check_after_dispatch()?;
    engine.operator.with_recording_publication(
        &entry.owner, target_key.as_deref(),
        entry.operator_stop.load(std::sync::atomic::Ordering::Acquire), || output.commit(),
    )?;
    let mut status = entry.status.lock().unwrap();
    status.bytes = bytes;
    status.state = "completed".into();
    status.path = Some(output.final_path.to_string_lossy().into());
    drop(status);
    drop(stop);
    output.cleanup_published();
    Ok(())
}

fn writer_width(entry: &Entry) -> u32 {
    entry.status.lock().unwrap().pixel_width
}

/// Public kqueue NOTE_EXIT binds the process instance, avoiding PID-reuse liveness guesses.
struct Owner {
    fd: std::os::fd::OwnedFd,
    exited: std::cell::Cell<bool>,
}
impl Owner {
    fn new(pid: u32) -> Result<Self, EngineError> {
        use std::os::fd::{AsRawFd, FromRawFd};
        if pid == 0 || pid > i32::MAX as u32 {
            return Err(failure(
                "recording_owner_invalid",
                "Transport owner process ID is invalid",
            ));
        }
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(failure(
                "recording_owner_unavailable",
                "Process-exit monitoring is unavailable",
            ));
        }
        let owner = Self {
            fd: unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) },
            exited: std::cell::Cell::new(false),
        };
        if unsafe { libc::fcntl(owner.fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
            return Err(failure(
                "recording_owner_unavailable",
                "Process-exit monitor could not be isolated",
            ));
        }
        let event = libc::kevent {
            ident: pid as usize,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        if unsafe {
            libc::kevent(
                owner.fd.as_raw_fd(),
                &event,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        } != 0
        {
            return Err(failure(
                "recording_owner_unavailable",
                "Transport owner could not be monitored",
            ));
        }
        Ok(owner)
    }
    fn exited(&self) -> bool {
        use std::os::fd::AsRawFd;
        if self.exited.get() {
            return true;
        }
        let mut event = std::mem::MaybeUninit::<libc::kevent>::uninit();
        let zero = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        let exited = unsafe {
            libc::kevent(
                self.fd.as_raw_fd(),
                std::ptr::null(),
                0,
                event.as_mut_ptr(),
                1,
                &zero,
            ) != 0
        };
        self.exited.set(exited);
        exited
    }
}
