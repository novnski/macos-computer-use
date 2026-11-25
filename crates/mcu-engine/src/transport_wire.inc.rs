fn handle_connection(
    mut stream: UnixStream,
    engine: LocalEngine,
    max_frame_bytes: usize,
    controls: Arc<Mutex<HashMap<Uuid, RequestControl>>>,
    pending_cancels: Arc<Mutex<HashSet<Uuid>>>,
    owner: Option<EngineOwner>,
) {
    let received = std::time::Instant::now();
    let _ = stream.set_read_timeout(Some(Duration::from_secs(35)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(35)));
    let frame = match read_frame(&mut stream, max_frame_bytes) {
        Ok(value) => value,
        Err(error) => {
            let _ = write_reply(
                &mut stream,
                &EngineReply::failure(
                    Uuid::nil(),
                    "invalid_engine_frame",
                    error.to_string(),
                    Outcome::Error,
                ),
                max_frame_bytes,
            );
            return;
        }
    };
    let message: EngineMessage = match serde_json::from_slice(&frame) {
        Ok(value) => value,
        Err(error) => {
            let _ = write_reply(
                &mut stream,
                &EngineReply::failure(
                    Uuid::nil(),
                    "invalid_engine_frame",
                    error.to_string(),
                    Outcome::Error,
                ),
                max_frame_bytes,
            );
            return;
        }
    };
    let (
        id,
        trace,
        timeout_ms,
        deadline_monotonic_ns,
        session_id,
        input_wait_ms,
        activity_client,
        activity_summary,
        progress,
        capture_artifact_v1,
        request,
    ) = match message {
        EngineMessage::Cancel { id } => {
            let (id, expected_owner) = id.into_parts();
            if expected_owner.is_some() && expected_owner != owner {
                return;
            }
            // Hold the registration guard until the pending cancel is recorded. Otherwise a
            // call can register and check pending between these two operations, losing Stop.
            let registered = controls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(control) = registered.get(&id) {
                control.cancel();
            } else {
                let mut pending = pending_cancels
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if pending.len() >= 256 {
                    pending.clear();
                }
                pending.insert(id);
            }
            return;
        }
        EngineMessage::Call {
            id,
            trace,
            timeout_ms,
            deadline_monotonic_ns,
            session_id,
            input_wait_ms,
            activity_client,
            activity_summary,
            progress,
            capture_artifact_v1,
            request,
        } => {
            let (session_id, expected_owner) = session_id.into_parts();
            if expected_owner.is_some() && expected_owner != owner {
                let _ = write_reply(
                    &mut stream,
                    &EngineReply::failure(
                        id,
                        ENGINE_OWNER_MISMATCH,
                        "This request belongs to another engine owner".into(),
                        Outcome::Refused,
                    ),
                    max_frame_bytes,
                );
                return;
            }
            (
                id,
                *trace,
                timeout_ms,
                deadline_monotonic_ns,
                session_id,
                input_wait_ms,
                activity_client,
                activity_summary,
                progress,
                capture_artifact_v1,
                *request,
            )
        }

    };
    let _work = if matches!(&request, EngineRequest::Health) {
        None
    } else {
        match WorkPermit::acquire() {
            Some(permit) => Some(permit),
            None => {
                let _ = write_reply(
                    &mut stream,
                    &EngineReply::failure(
                        id,
                        "engine_busy",
                        "engine work limit reached".into(),
                        Outcome::Refused,
                    ),
                    max_frame_bytes,
                );
                return;
            }
        }
    };
    let ceiling = if matches!(&request,EngineRequest::Structured(options) if options.action=="shortcut_run")
    {
        305_000
    } else if matches!(&request, EngineRequest::ActionContract(_)) {
        215_000
    } else {
        120_000
    };
    let ceiling = ceiling.max(crate::workflow_request_budget_ms(&request).unwrap_or(0));
    let mut timeout = Duration::from_millis(timeout_ms.clamp(1, ceiling));
    if let Some(deadline) = deadline_monotonic_ns {
        // An unavailable clock fails closed. Old clients without the optional field retain
        // their bounded relative timeout; new clients never gain budget while in transit.
        timeout = timeout.min(Duration::from_nanos(
            deadline.saturating_sub(monotonic_nanos().unwrap_or(u64::MAX)),
        ));
    }
    if input_wait_ms > 5_000 {
        let _ = write_json_line(
            &mut stream,
            &EngineReply::failure(
                id,
                "invalid_input",
                "input_wait_ms must be at most 5000".to_string(),
                Outcome::Refused,
            ),
        );
        return;
    }
    if deadline_monotonic_ns.is_none() {
        timeout = timeout.saturating_sub(received.elapsed());
    }
    let owner_started = std::time::Instant::now();
    let peer = match crate::process_owner::socket_peer_owner(&stream) {
        Ok(peer) => peer,
        Err(error) => {
            let _ = write_reply(
                &mut stream,
                &EngineReply::failure(id, error.code(), error.to_string(), error.outcome()),
                max_frame_bytes,
            );
            return;
        }
    };
    timeout = timeout.saturating_sub(owner_started.elapsed());
    let control = RequestControl::with_timeout_for_session(timeout, session_id)
        .with_input_wait(Duration::from_millis(input_wait_ms))
        .with_activity(activity_client.as_deref(), activity_summary.as_deref())
        .with_received_at(received)
        .with_peer_owner(peer);
    let control = if capture_artifact_v1 && engine.capture_artifact_enabled() {
        match engine.capture_artifact_admission(&request, control) {
            Ok(control) => control,
            Err(error) => { let _ = write_reply(&mut stream, &EngineReply::failure(id, error.code(), error.to_string(), error.outcome()), max_frame_bytes); return; }
        }
    } else { control };
    // Refuse before admission if this host cannot carry the bounded lifecycle reply.
    // Substituting a frame-size error after accepting stop would strand a stopping engine.
    if matches!(
        &request,
        EngineRequest::Lifecycle(crate::LifecycleRequest::ShutdownIfIdle { .. })
    ) && max_frame_bytes < 1024
    {
        let _ = write_reply(
            &mut stream,
            &EngineReply::failure(
                id,
                "engine_reply_too_large",
                "Lifecycle shutdown requires a reply budget of at least 1024 bytes".into(),
                Outcome::Refused,
            ),
            max_frame_bytes,
        );
        return;
    }
    let mut registered = controls
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    registered.insert(id, control.clone());
    if pending_cancels
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id)
    {
        control.cancel();
    }
    drop(registered);
    // A complete frame can have queued while its cancelled client closed the connection.
    // Check synchronously before dispatch rather than waiting for the monitor to be scheduled.
    if peer_closed(&stream) {
        control.cancel();
    }
    let monitor_done = Arc::new(AtomicBool::new(false));
    let monitor = stream.try_clone().ok().and_then(|monitor_stream| {
        let monitor_control = control.clone();
        let monitor_done = monitor_done.clone();
        std::thread::Builder::new()
            .name("mcu-engine-peer-watch".to_string())
            .spawn(move || {
                let mut descriptor = libc::pollfd {
                    fd: monitor_stream.as_raw_fd(),
                    events: libc::POLLIN | libc::POLLHUP | libc::POLLERR,
                    revents: 0,
                };
                while !monitor_done.load(Ordering::Acquire) {
                    // SAFETY: descriptor references the cloned socket owned by this thread.
                    let result = unsafe { libc::poll(&raw mut descriptor, 1, 50) };
                    if result > 0
                        && (descriptor.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)
                            != 0
                            || peer_closed(&monitor_stream))
                    {
                        if !monitor_done.load(Ordering::Acquire) {
                            monitor_control.cancel();
                        }
                        break;
                    }
                    if result < 0
                        && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted
                    {
                        break;
                    }
                }
            })
            .ok()
    });
    if monitor.is_none() {
        // A request without its disconnect monitor cannot honor cancellation under saturation.
        control.cancel();
    }
    let progress_mode = progress && matches!(&request, EngineRequest::NativeBatch(_));
    let progress_writer = if progress_mode {
        ProgressWriter::start(&stream, id, max_frame_bytes, control.clone()).ok()
    } else {
        None
    };
    let control = if let Some(writer) = &progress_writer {
        control.with_batch_progress(writer.listener())
    } else {
        control
    };
    // Preserve the absolute terminal budget even if the optional progress writer cannot start.
    let terminal_control = control.clone();
    let public_observation_id = request.diagnostic_observation_id().map(str::to_owned);
    let wants_artifacts = terminal_control.artifact_output();
    let result = engine.handle_controlled(request, trace, control).and_then(|mut response| {
        if wants_artifacts { engine.prepare_capture_transport(&mut response, &terminal_control)?; }
        Ok(response)
    });
    let reply = match result {
        Ok(response) => {
            let owner_binding = owner.is_some() && matches!(&response, EngineResponse::Health(_));
            let mut reply = EngineReply::success(id, response);
            reply.owner_binding = owner_binding;
            reply
        }
        Err(error) => {
            let error = engine.decorate_public_error(public_observation_id.as_deref(), &terminal_control, error);
            let mut reply =
                EngineReply::failure(id, error.code(), error.to_string(), error.outcome());
            if let Some(failure) = reply.error.as_mut() {
                failure.details = error.details().cloned();
            }
            reply
        }
    };
    controls
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id);
    monitor_done.store(true, Ordering::Release);
    // Each connection carries one request. Wake the cloned reader after dispatch completes;
    // the write half still carries the terminal reply and any pending progress.
    let _ = stream.shutdown(Shutdown::Read);
    let accepted_shutdown = match &reply.data {
        Some(EngineResponse::Lifecycle(status)) if status.accepted => Some(status.instance_id),
        _ => None,
    };
    if let Some(writer) = progress_writer {
        writer.finish(reply);
    } else if progress_mode {
        if send_terminal(&stream, &reply, max_frame_bytes, &terminal_control).is_err() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    } else {
        let _ = write_reply(&mut stream, &reply, max_frame_bytes);
    }
    // This includes a failed peer write: the attempt has completed and no request is
    // orphaned. Never publish exit readiness before the accepted reply is attempted.
    if let Some(instance_id) = accepted_shutdown {
        engine.lifecycle_reply_drained(instance_id);
    }
    if let Some(monitor) = monitor {
        let _ = monitor.join();
    }
}

fn write_reply(
    stream: &mut UnixStream,
    reply: &EngineReply,
    max_frame_bytes: usize,
) -> Result<(), ProtocolError> {
    let mut encoded = crate::safe_json::to_vec(reply)?;
    if encoded.len() > max_frame_bytes {
        encoded = crate::safe_json::to_vec(&EngineReply::failure(
            reply.id,
            "engine_reply_too_large",
            format!("engine reply exceeds {max_frame_bytes} bytes"),
            Outcome::Error,
        ))?;
    }
    stream.write_all(&encoded)?;
    stream.write_all(b"\n")?;
    stream.flush()?;
    Ok(())
}

fn write_failure(
    mut stream: UnixStream,
    code: &str,
    message: String,
    max_frame_bytes: usize,
) -> Result<(), ProtocolError> {
    write_reply(
        &mut stream,
        &EngineReply::failure(Uuid::nil(), code, message, Outcome::Error),
        max_frame_bytes,
    )
}

fn read_frame(reader: &mut impl Read, limit: usize) -> Result<Vec<u8>, ProtocolError> {
    let mut frame = Vec::with_capacity(4096);
    let mut chunk = [0_u8; 8192];
    loop {
        let count = reader.read(&mut chunk)?;
        if count == 0 {
            return Err(ProtocolError::Io(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "engine peer closed before newline",
            )));
        }
        if let Some(newline) = chunk[..count].iter().position(|byte| *byte == b'\n') {
            if frame.len().saturating_add(newline) > limit {
                return Err(ProtocolError::FrameTooLarge { limit });
            }
            frame.extend_from_slice(&chunk[..newline]);
            return Ok(frame);
        }
        if frame.len().saturating_add(count) > limit {
            return Err(ProtocolError::FrameTooLarge { limit });
        }
        frame.extend_from_slice(&chunk[..count]);
    }
}
