fn handle_connection(
    mut stream: UnixStream,
    engine: LocalEngine,
    max_frame_bytes: usize,
    controls: Arc<Mutex<HashMap<Uuid, RequestControl>>>,
    pending_cancels: Arc<Mutex<HashSet<Uuid>>>,
) {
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
    let (id, trace, timeout_ms, session_id, request) = match message {
        EngineMessage::Cancel { id } => {
            if let Some(control) = controls
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&id)
                .cloned()
            {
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
            session_id,
            request,
        } => (id, *trace, timeout_ms, session_id, *request),
    };
    let control = RequestControl::with_timeout_for_session(
        Duration::from_millis(timeout_ms.clamp(1, 120_000)),
        session_id,
    );
    controls
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(id, control.clone());
    if pending_cancels
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id)
    {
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
                    events: libc::POLLHUP | libc::POLLERR,
                    revents: 0,
                };
                while !monitor_done.load(Ordering::Acquire) {
                    // SAFETY: descriptor references the cloned socket owned by this thread.
                    let result = unsafe { libc::poll(&raw mut descriptor, 1, 50) };
                    if result > 0
                        && descriptor.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)
                            != 0
                    {
                        monitor_control.cancel();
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
    let reply = match engine.handle_controlled(request, trace, control) {
        Ok(response) => EngineReply::success(id, response),
        Err(error) => EngineReply::failure(id, error.code(), error.to_string(), error.outcome()),
    };
    controls
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .remove(&id);
    monitor_done.store(true, Ordering::Release);
    if let Some(monitor) = monitor {
        let _ = monitor.join();
    }
    let _ = write_reply(&mut stream, &reply, max_frame_bytes);
}

fn write_reply(
    stream: &mut UnixStream,
    reply: &EngineReply,
    max_frame_bytes: usize,
) -> Result<(), ProtocolError> {
    let mut encoded = serde_json::to_vec(reply)?;
    if encoded.len() > max_frame_bytes {
        encoded = serde_json::to_vec(&EngineReply::failure(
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
