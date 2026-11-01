// bounded admission slots are full. Closing this request's own socket is the independent
// cancellation path; the host watches peer EOF even if it cannot admit another connection.
struct ClientCancellationWatch {
    done: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl ClientCancellationWatch {
    fn start(stream: &UnixStream, control: &RequestControl) -> Result<Self, EngineError> {
        let stream = stream
            .try_clone()
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        let control = control.clone();
        let done = Arc::new(AtomicBool::new(false));
        let thread_done = done.clone();
        let thread = std::thread::Builder::new()
            .name("mcu-engine-cancel-watch".to_string())
            .spawn(move || {
                while !thread_done.load(Ordering::Acquire) {
                    if control.cancelled.load(Ordering::Acquire) {
                        let _ = stream.shutdown(Shutdown::Both);
                        break;
                    }
                    std::thread::park_timeout(Duration::from_millis(25));
                }
            })
            .map_err(|error| EngineError::Transport(error.to_string()))?;
        Ok(Self {
            done,
            thread: Some(thread),
        })
    }
}

impl Drop for ClientCancellationWatch {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        // Wake immediately on ordinary completion; do not add a polling interval to every run.
        if let Some(thread) = self.thread.take() {
            thread.thread().unpark();
            let _ = thread.join();
        }
    }
}

fn peer_closed(stream: &UnixStream) -> bool {
    let mut byte = 0_u8;
    // SAFETY: byte is writable for one byte and the nonblocking peek leaves frame data intact.
    let count = unsafe {
        libc::recv(
            stream.as_raw_fd(),
            (&raw mut byte).cast(),
            1,
            libc::MSG_PEEK | libc::MSG_DONTWAIT,
        )
    };
    count == 0
        || (count < 0
            && !matches!(
                std::io::Error::last_os_error().kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
            ))
}
