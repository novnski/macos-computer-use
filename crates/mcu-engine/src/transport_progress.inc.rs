// One optional, bounded event stream for a single authenticated engine request.

struct ProgressState {
    latest: Option<crate::BatchProgress>,
    terminal: Option<EngineReply>,
    closed: bool,
}

struct ProgressWriter {
    shared: Arc<(Mutex<ProgressState>, std::sync::Condvar)>,
    thread: Option<JoinHandle<()>>,
}

impl ProgressWriter {
    fn start(
        stream: &UnixStream,
        id: Uuid,
        max_frame_bytes: usize,
        control: RequestControl,
    ) -> std::io::Result<Self> {
        let output = stream.try_clone()?;
        let shared = Arc::new((
            Mutex::new(ProgressState { latest: None, terminal: None, closed: false }),
            std::sync::Condvar::new(),
        ));
        let writer = shared.clone();
        let thread = std::thread::Builder::new().name("mcu-engine-progress".into()).spawn(move || {
            loop {
                let (lock, changed) = &*writer;
                let mut state = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                while !state.closed && state.latest.is_none() && state.terminal.is_none() {
                    state = changed.wait(state).unwrap_or_else(std::sync::PoisonError::into_inner);
                }
                if let Some(reply) = state.terminal.take() {
                    state.closed = true;
                    drop(state);
                    if send_terminal(&output, &reply, max_frame_bytes, &control).is_err() {
                        // Never append a second frame after a partial terminal write.
                        let _ = output.shutdown(Shutdown::Both);
                    }
                    break;
                }
                if state.closed { break; }
                let event = state.latest.take();
                drop(state);
                if let Some(progress) = event
                    && !control.cancelled.load(Ordering::Acquire)
                    && !control.remaining().is_some_and(|remaining| remaining.is_zero())
                    && send_progress(&output, &EngineProgressFrame { id, progress }).is_err()
                {
                    // A partial frame is never followed by a terminal frame. Closing causes the
                    // peer watch to cancel and the caller to report an unknown outcome.
                    let _ = output.shutdown(Shutdown::Both);
                    break;
                }
            }
            let (lock, changed) = &*writer;
            let mut state = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            state.closed = true;
            changed.notify_all();
        })?;
        Ok(Self { shared, thread: Some(thread) })
    }

    fn listener(&self) -> Arc<dyn Fn(crate::BatchProgress) + Send + Sync> {
        let weak = Arc::downgrade(&self.shared);
        Arc::new(move |event| {
            let Some(shared) = weak.upgrade() else { return };
            let (lock, changed) = &*shared;
            if let Ok(mut state) = lock.try_lock()
                && !state.closed && state.terminal.is_none()
            {
                state.latest = Some(event);
                changed.notify_one();
            };
        })
    }

    fn finish(mut self, reply: EngineReply) {
        let (lock, changed) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.closed {
            state.latest = None;
            state.terminal = Some(reply);
            changed.notify_one();
        }
        drop(state);
        if let Some(thread) = self.thread.take() { let _ = thread.join(); }
    }
}

impl Drop for ProgressWriter {
    fn drop(&mut self) {
        let (lock, changed) = &*self.shared;
        let mut state = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        state.closed = true;
        changed.notify_one();
        drop(state);
        if let Some(thread) = self.thread.take() { let _ = thread.join(); }
    }
}

fn send_terminal(
    stream: &UnixStream,
    reply: &EngineReply,
    max_frame_bytes: usize,
    control: &RequestControl,
) -> std::io::Result<()> {
    // A slow reader cannot renew this total budget by accepting one byte per write timeout.
    let budget = control.remaining().unwrap_or(Duration::from_secs(10))
        .saturating_add(Duration::from_secs(2)).min(Duration::from_secs(10));
    let deadline = std::time::Instant::now() + budget;
    let mut encoded = crate::safe_json::to_vec(reply).map_err(std::io::Error::other)?;
    if encoded.len() > max_frame_bytes {
        encoded = crate::safe_json::to_vec(&EngineReply::failure(
            reply.id, "engine_reply_too_large", format!("engine reply exceeds {max_frame_bytes} bytes"), Outcome::Error,
        )).map_err(std::io::Error::other)?;
    }
    if encoded.len() > max_frame_bytes { return Err(std::io::Error::other("engine terminal frame too large")); }
    encoded.push(b'\n');
    let mut written = 0;
    while written < encoded.len() {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "engine terminal write timed out"));
        }
        // SAFETY: the slice and fd are live; MSG_DONTWAIT does not modify shared descriptor flags.
        let result = unsafe {
            libc::send(stream.as_raw_fd(), encoded[written..].as_ptr().cast(), encoded.len() - written,
                libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL)
        };
        if result > 0 { written += result as usize; continue; }
        if result == 0 { return Err(std::io::Error::other("terminal socket closed")); }
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::Interrupted { continue; }
        if error.kind() != std::io::ErrorKind::WouldBlock { return Err(error); }
        let mut poll = libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLOUT, revents: 0 };
        let millis = remaining.as_millis().clamp(1, 1000) as i32;
        // SAFETY: poll receives one live descriptor and a finite timeout.
        let ready = unsafe { libc::poll(&raw mut poll, 1, millis) };
        if ready < 0 && std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

fn send_progress(stream: &UnixStream, frame: &EngineProgressFrame) -> std::io::Result<()> {
    let mut bytes = serde_json::to_vec(frame).map_err(std::io::Error::other)?;
    bytes.push(b'\n');
    if bytes.len() > 1024 { return Err(std::io::Error::other("oversized progress frame")); }
    let mut written = 0;
    let deadline = std::time::Instant::now() + Duration::from_millis(100);
    while written < bytes.len() {
        // SAFETY: the slice and socket remain live, and MSG_DONTWAIT never changes shared fd flags.
        let result = unsafe {
            libc::send(stream.as_raw_fd(), bytes[written..].as_ptr().cast(), bytes.len() - written,
                libc::MSG_DONTWAIT | libc::MSG_NOSIGNAL)
        };
        if result > 0 { written += result as usize; continue; }
        if result == 0 { return Err(std::io::Error::other("progress socket closed")); }
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::Interrupted { continue; }
        if error.kind() != std::io::ErrorKind::WouldBlock { return Err(error); }
        if written == 0 { return Ok(()); } // No bytes sent: discard this update safely.
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() { return Err(error); }
        let mut poll = libc::pollfd { fd: stream.as_raw_fd(), events: libc::POLLOUT, revents: 0 };
        // SAFETY: poll references one live descriptor and a finite timeout.
        let ready = unsafe { libc::poll(&raw mut poll, 1, remaining.as_millis().min(100) as i32) };
        if ready <= 0 { return Err(std::io::Error::other("partial progress write timed out")); }
    }
    Ok(())
}

// A macOS AF_UNIX peer close can make SO_RCVTIMEO fail with EINVAL even though
// bytes are still queued. Probe without consuming data or changing fd flags; the
// only reader can then drain bytes (or EOF) without blocking. XNU disconnect and
// socket-option behavior: apple-oss-distributions/xnu bsd/kern/uipc_usrreq.c,
// uipc_socket2.c and uipc_socket.c (soisdisconnected / sosetoptlock).
#[cfg(target_os = "macos")]
fn can_drain_disconnected_progress(stream: &UnixStream, error: &std::io::Error) -> bool {
    if error.raw_os_error() != Some(libc::EINVAL) { return false; }
    let mut byte = 0_u8;
    // SAFETY: byte is writable, stream is live, and both flags preserve socket state.
    unsafe { libc::recv(stream.as_raw_fd(), (&raw mut byte).cast(), 1,
        libc::MSG_PEEK | libc::MSG_DONTWAIT) >= 0 }
}

fn read_progress_frame(
    reader: &mut std::io::BufReader<&mut UnixStream>,
    limit: usize,
    deadline: std::time::Instant,
) -> Result<Vec<u8>, ProtocolError> {
    use std::io::BufRead;
    let mut frame = Vec::new();
    loop {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Err(ProtocolError::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, "engine deadline elapsed")));
        }
        if reader.buffer().is_empty()
            && let Err(error) = reader.get_mut().set_read_timeout(Some(remaining))
        {
            #[cfg(target_os = "macos")]
            let can_drain = can_drain_disconnected_progress(reader.get_ref(), &error);
            #[cfg(not(target_os = "macos"))]
            let can_drain = false;
            if !can_drain { return Err(ProtocolError::Io(error)); }
        }
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Err(ProtocolError::Io(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "engine peer closed before newline")));
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let bytes = newline.unwrap_or(available.len());
        if frame.len().saturating_add(bytes) > limit {
            return Err(ProtocolError::FrameTooLarge { limit });
        }
        frame.extend_from_slice(&available[..bytes]);
        reader.consume(bytes + usize::from(newline.is_some()));
        if newline.is_some() { return Ok(frame); }
    }
}
