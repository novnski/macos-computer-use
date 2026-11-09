fn recording_active(value: &Arc<Entry>) -> bool {
    !value.settled.load(std::sync::atomic::Ordering::Acquire)
}

fn require_recording_start_capacity(
    entries: &HashMap<String, Arc<Entry>>,
    owner: &str,
) -> Result<(), EngineError> {
    if entries
        .values()
        .filter(|value| value.owner == owner && recording_active(value))
        .count()
        >= 2
    {
        return Err(failure(
            "recording_already_active",
            "This session already has two active recordings; inspect or stop them before starting another",
        ));
    }
    if entries
        .values()
        .filter(|value| recording_active(value))
        .count()
        >= 4
    {
        return Err(failure(
            "recording_capacity",
            "Four recordings are already active",
        ));
    }
    Ok(())
}

pub(crate) fn start(
    engine: &LocalEngine,
    options: RecordingOptions,
    control: &RequestControl,
) -> Result<RecordingStatus, EngineError> {
    control.check_before_dispatch()?;
    if options.audio {
        return Err(failure(
            "recording_audio_unsupported",
            "Audio recording is unsupported; no recording was started",
        ));
    }
    if !["auto", "asset_writer", "sampled_asset_writer"].contains(&options.engine.as_str()) {
        return Err(failure(
            "recording_engine_unsupported",
            "Only privacy-masked asset_writer or sampled_asset_writer recordings are supported",
        ));
    }
    if !(1..=30).contains(&options.fps)
        || !(1..=1800).contains(&options.max_duration_seconds)
        || !(65_536..=4_294_967_296).contains(&options.max_bytes)
    {
        return Err(failure(
            "invalid_recording_bounds",
            "fps must be 1–30, duration 1–1800 seconds, bytes 65536–4294967296",
        ));
    }
    let duration_ms = options
        .max_duration_ms
        .unwrap_or(u64::from(options.max_duration_seconds) * 1000);
    if !(500..=1_800_000).contains(&duration_ms) {
        return Err(failure(
            "invalid_recording_bounds",
            "maxDurationMs must be 500–1800000",
        ));
    }
    if options
        .label
        .as_ref()
        .is_some_and(|label| label.len() > 1024 || label.contains('\0'))
    {
        return Err(failure(
            "invalid_input",
            "Recording label is too long or invalid",
        ));
    }
    // Reject a known session/capacity conflict before SCK dispatch. The same check repeats under
    // the insertion lock after the initial capture because another caller can win that interval.
    {
        let entries = engine.recordings.entries.lock().unwrap();
        require_recording_start_capacity(&entries, control.session_id())?;
    }
    let owner = Owner::new(options.owner_pid)?;
    // Initial authority and pixels are established synchronously before a background writer exists.
    let first = engine.guarded_capture(
        CaptureOptions {
            target: options.target.clone(),
            window_id: options.window_id,
        },
        control,
    )?;
    control.check_before_dispatch()?;
    let id = uuid::Uuid::new_v4().to_string();
    let status = RecordingStatus {
        recording_id: id.clone(),
        state: "starting".into(),
        app: first.app.clone(),
        window_id: first.window_id,
        fps: options.fps,
        audio: false,
        engine: if options.engine == "sampled_asset_writer" || options.fps <= 5 {
            "sck_sampled_asset_writer"
        } else {
            "sck_stream_asset_writer"
        }
        .into(),
        started_at: chrono::Utc::now().to_rfc3339(),
        frames: 0,
        redacted_frames: 0,
        max_redactions: 0,
        pixel_width: first.pixel_width,
        pixel_height: first.pixel_height,
        max_duration_seconds: duration_ms.div_ceil(1000) as u16,
        max_duration_ms: duration_ms,
        max_bytes: options.max_bytes,
        stop_reason: None,
        error_code: None,
        path: None,
        final_path: None,
        bytes: 0,
        duration_seconds: 0.0,
    };
    let entry = Arc::new(Entry {
        owner: control.session_id().into(),
        status: Mutex::new(status),
        stop: Mutex::new(None),
        operator_stop: std::sync::atomic::AtomicBool::new(false),
        control: control.detached_for_session(),
        settled: std::sync::atomic::AtomicBool::new(false),
    });
    let output = files::Output::new(&id, options.directory.as_deref(), options.label.as_deref())?;
    entry.status.lock().unwrap().final_path = Some(output.final_path.to_string_lossy().into());
    {
        let mut entries = engine.recordings.entries.lock().unwrap();
        require_recording_start_capacity(&entries, &entry.owner)?;
        if entries.len() >= 32 {
            entries.retain(|_, value| recording_active(value));
        }
        entries.insert(id.clone(), entry.clone());
    }
    if let Err(error) = control.check_before_dispatch() {
        let reason = if matches!(error, EngineError::TimeoutBeforeDispatch) {
            "start_timeout"
        } else {
            "start_cancelled"
        };
        *entry.stop.lock().unwrap() = Some(reason);
        entry.control.cancel();
        {
            let mut status = entry.status.lock().unwrap();
            status.state = "cancelled".into();
            status.stop_reason = Some(reason.into());
        }
        drop(output);
        entry
            .settled
            .store(true, std::sync::atomic::Ordering::Release);
        entry.control.notify_cleanup_changed();
        return Err(pending("recording_start_pending", "Start"));
    }
    let worker = entry.clone();
    let worker_engine = engine.clone();
    if std::thread::Builder::new()
        .name("mcu-recording".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                objc2::rc::autoreleasepool(|_| {
                    run(&worker_engine, &worker, &options, &output, owner, first)
                })
            }))
            .unwrap_or_else(|_| {
                Err(failure(
                    "recording_worker_failed",
                    "Recording worker stopped unexpectedly; partial output was discarded",
                ))
            });
            drop(output);
            if let Err(error) = result {
                let mut status = worker.status.lock().unwrap();
                status.state = "failed".into();
                status.error_code = Some(error.code().into());
                status.stop_reason = Some(error.code().into());
                status.path = None;
            }
            worker_engine
                .presentation
                .recording(&worker.status.lock().unwrap().clone(), &worker.owner);
            worker
                .settled
                .store(true, std::sync::atomic::Ordering::Release);
            worker.control.notify_cleanup_changed();
        })
        .is_err()
    {
        entry.status.lock().unwrap().state = "failed".into();
        entry
            .settled
            .store(true, std::sync::atomic::Ordering::Release);
        entry.control.notify_cleanup_changed();
        return Err(failure(
            "recording_start_failed",
            "Recording thread could not start",
        ));
    }
    engine
        .presentation
        .recording(&entry.status.lock().unwrap().clone(), &entry.owner);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        // The entry/thread already exist. Cancellation cannot now establish a no-op start.
        // Sharing the publication fence also preserves a completion committed before cancellation.
        let mut stop = entry.stop.lock().unwrap();
        let status = entry.status.lock().unwrap().clone();
        if !matches!(
            status.state.as_str(),
            "starting" | "recording" | "finishing"
        ) {
            return Ok(status);
        }
        let interrupted = control.check_before_dispatch();
        if interrupted.is_err() || Instant::now() >= deadline {
            let reason = if matches!(interrupted, Err(EngineError::TimeoutBeforeDispatch))
                || Instant::now() >= deadline
            {
                "start_timeout"
            } else {
                "start_cancelled"
            };
            stop.get_or_insert(reason);
            entry.control.cancel();
            return Err(pending("recording_start_pending", "Start"));
        }
        if status.state != "starting" {
            return Ok(status);
        }
        drop(stop);
        std::thread::sleep(Duration::from_millis(5));
    }
}
