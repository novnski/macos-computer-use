use std::{
    fs::{self, File, OpenOptions},
    io::{BufWriter, Write},
    os::unix::{
        fs::FileExt,
        fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
        io::AsRawFd,
    },
    sync::Mutex,
};

use super::*;

static STDERR_GATE: Mutex<()> = Mutex::new(());
const MAX_RECOVERY_BYTES: usize = 16 * 1024;

fn write_stderr(encoded: &[u8]) -> std::io::Result<()> {
    let _guard = STDERR_GATE
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    std::io::stderr().lock().write_all(encoded)
}

pub(super) fn try_write_terminal_stderr(encoded: &[u8]) {
    let Ok(_guard) = STDERR_GATE.try_lock() else {
        return;
    };
    let mut metadata = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: metadata points to writable storage and stderr is never closed or reconfigured.
    if unsafe { libc::fstat(libc::STDERR_FILENO, metadata.as_mut_ptr()) } != 0 {
        return;
    }
    // SAFETY: successful fstat initialized metadata.
    let kind = unsafe { metadata.assume_init() }.st_mode & libc::S_IFMT;
    // Pipes and sockets can fill between poll and write, including from a child process sharing
    // stderr. Never change their descriptor flags or risk a partial terminal JSON record.
    if !matches!(kind, libc::S_IFREG | libc::S_IFCHR) {
        return;
    }
    let mut ready = libc::pollfd {
        fd: libc::STDERR_FILENO,
        events: libc::POLLOUT,
        revents: 0,
    };
    // SAFETY: ready points to one valid pollfd; a zero timeout never waits for readiness.
    if unsafe { libc::poll(&raw mut ready, 1, 0) } <= 0 || ready.revents & libc::POLLOUT == 0 {
        return;
    }
    // SAFETY: encoded is readable for its length. One best-effort write bypasses the global
    // Rust stderr lock, which unrelated logging could hold. No retry on an uncertain write.
    unsafe {
        libc::write(libc::STDERR_FILENO, encoded.as_ptr().cast(), encoded.len());
    }
}

pub(super) fn prepare_parent(path: &Path) -> Result<(), TelemetryError> {
    let parent = path.parent().ok_or(TelemetryError::MissingParent)?;
    let existed = parent.exists();
    fs::create_dir_all(parent)?;
    if !existed {
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }
    let metadata = parent.symlink_metadata()?;
    // SAFETY: `geteuid` has no parameters, returns process metadata and cannot invalidate memory.
    let effective_user = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != effective_user || metadata.mode() & 0o077 != 0 {
        return Err(TelemetryError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "telemetry directory must be owned by the current user and mode 0700",
        )));
    }
    Ok(())
}

pub(super) fn writer_loop(
    receiver: Receiver<WriterMessage>,
    config: TelemetryConfig,
    mut file: Option<BufWriter<File>>,
    counters: Arc<Counters>,
    fault: Event,
) {
    let reporter = FaultReporter {
        event: fault,
        started: Instant::now(),
        counters: counters.clone(),
    };
    let mut bytes = file
        .as_ref()
        .and_then(|writer| writer.get_ref().metadata().ok())
        .map_or(0, |metadata| metadata.len());

    // A final sparse event must become visible without another event or shutdown. The
    // writer blocks indefinitely when clean; only pending bytes arm a bounded flush.
    let mut flush_at: Option<Instant> = None;
    loop {
        if flush_at.is_some_and(|at| Instant::now() >= at) {
            if let Some(writer) = file.as_mut()
                && let Err(error) = writer.flush()
            {
                counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                reporter.report(error);
            }
            flush_at = None;
        }
        let message = if let Some(at) = flush_at {
            match receiver.recv_timeout(at.saturating_duration_since(Instant::now())) {
                Ok(message) => message,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        } else {
            match receiver.recv() {
                Ok(message) => message,
                Err(_) => break,
            }
        };

        match message {
            WriterMessage::Event(mut event) => {
                counters.queued.fetch_sub(1, Ordering::Relaxed);
                event.dropped_total = counters.dropped_total.load(Ordering::Relaxed);
                let mut encoded = match serde_json::to_vec(&event) {
                    Ok(value) => value,
                    Err(error) => {
                        counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                        reporter.report(error);
                        continue;
                    }
                };
                encoded.push(b'\n');
                let mut delivered = false;
                if config.stderr {
                    if let Err(error) = write_stderr(&encoded) {
                        counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                        reporter.report(error);
                    } else {
                        delivered = true;
                    }
                }
                if config.file.is_some() && encoded.len() as u64 > config.max_file_bytes {
                    counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                    reporter.report("event exceeds file bound");
                } else if let (Some(path), Some(writer)) = (config.file.as_deref(), file.as_mut()) {
                    if bytes.saturating_add(encoded.len() as u64) > config.max_file_bytes {
                        if let Err(error) = writer.flush() {
                            counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                            reporter.report(error);
                        }
                        drop(file.take());
                        file = rotate(path, config.retained_files)
                            .and_then(|()| open_log(path))
                            .map_err(|error| {
                                counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                                reporter.report(error);
                            })
                            .ok();
                        bytes = file
                            .as_ref()
                            .and_then(|writer| writer.get_ref().metadata().ok())
                            .map_or(0, |metadata| metadata.len());
                    }
                    if let Some(writer) = file.as_mut() {
                        match writer.write_all(&encoded) {
                            Ok(()) => {
                                flush_at.get_or_insert_with(|| {
                                    Instant::now() + Duration::from_millis(100)
                                });
                                bytes = bytes.saturating_add(encoded.len() as u64);
                                delivered = true;
                            }
                            Err(error) => {
                                counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                                reporter.report(error);
                            }
                        }
                    }
                }
                if delivered {
                    counters.written.fetch_add(1, Ordering::Relaxed);
                }
            }
            WriterMessage::Flush(done) => {
                flush_at = None;
                if let Some(writer) = file.as_mut()
                    && let Err(error) = writer.flush()
                {
                    counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                    reporter.report(error);
                }
                let _ = done.send(counters.writer_errors.load(Ordering::Relaxed) == 0);
            }
            WriterMessage::Shutdown(done) => {
                if let Some(writer) = file.as_mut()
                    && let Err(error) = writer.flush()
                {
                    counters.writer_errors.fetch_add(1, Ordering::Relaxed);
                    reporter.report(error);
                }
                let _ = done.send(counters.writer_errors.load(Ordering::Relaxed) == 0);
                break;
            }
        }
    }
}

pub(super) fn open_log(path: &Path) -> Result<BufWriter<File>, std::io::Error> {
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = file.metadata()?;
    // SAFETY: `geteuid` reads process metadata and takes no pointers.
    let effective_user = unsafe { libc::geteuid() };
    if !metadata.is_file()
        || metadata.uid() != effective_user
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "telemetry file must be owner-only",
        ));
    }
    // A crash can leave an uncommitted suffix. Recover only that suffix while the caller owns
    // the path; appending blindly would merge it with the first event of the next process.
    let length = metadata.len();
    let scan = length.min(MAX_RECOVERY_BYTES as u64) as usize;
    if scan != 0 {
        let mut tail = vec![0; scan];
        if file.read_at(&mut tail, length - scan as u64)? != scan {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        if tail.last() != Some(&b'\n') {
            let committed = match tail.iter().rposition(|byte| *byte == b'\n') {
                Some(index) => length - scan as u64 + index as u64 + 1,
                None if length <= MAX_RECOVERY_BYTES as u64 => 0,
                None => return Err(std::io::ErrorKind::InvalidData.into()),
            };
            file.set_len(committed)?;
        }
    }
    Ok(BufWriter::new(file))
}

pub(super) fn acquire_owner(path: &Path) -> Result<File, TelemetryError> {
    let mut lock_name = path.as_os_str().to_owned();
    lock_name.push(".owner");
    let lock = OpenOptions::new()
        .create(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(PathBuf::from(lock_name))?;
    let metadata = lock.metadata()?;
    // SAFETY: `geteuid` reads process metadata and takes no pointers.
    let effective_user = unsafe { libc::geteuid() };
    if !metadata.is_file()
        || metadata.uid() != effective_user
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err(TelemetryError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "telemetry owner file must be owner-only",
        )));
    }
    // SAFETY: the descriptor is valid until `lock` is dropped; flock has no borrowed pointers.
    let result = unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if result != 0 {
        let error = std::io::Error::last_os_error();
        return if error.kind() == std::io::ErrorKind::WouldBlock {
            Err(TelemetryError::AlreadyOwned)
        } else {
            Err(TelemetryError::Io(error))
        };
    }
    Ok(lock)
}

fn rotate(path: &Path, retained: usize) -> Result<(), std::io::Error> {
    // A caller can explicitly select any rotated name as its active trace. Hold every victim's
    // own writer lock before renaming/deleting it; the base-path lock alone cannot protect it.
    let mut owners = Vec::with_capacity(retained);
    for index in 1..=retained {
        let rotated = rotated_path(path, index);
        owners.push(acquire_owner(&rotated).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "rotation target is not exclusively owned",
            )
        })?);
        if let Ok(metadata) = rotated.symlink_metadata() {
            // SAFETY: geteuid has no arguments and reads process metadata only.
            let uid = unsafe { libc::geteuid() };
            if !metadata.is_file()
                || metadata.uid() != uid
                || metadata.mode() & 0o077 != 0
                || metadata.nlink() != 1
            {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
        }
    }
    if retained == 0 {
        match fs::remove_file(path) {
            Ok(()) => return Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        }
    }
    let oldest = rotated_path(path, retained);
    match fs::remove_file(oldest) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    for index in (1..retained).rev() {
        let from = rotated_path(path, index);
        let to = rotated_path(path, index + 1);
        match fs::rename(from, to) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    match fs::rename(path, rotated_path(path, 1)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn rotated_path(path: &Path, index: usize) -> PathBuf {
    let mut value = path.as_os_str().to_owned();
    value.push(format!(".{index}"));
    PathBuf::from(value)
}

struct FaultReporter {
    event: Event,
    started: Instant,
    counters: Arc<Counters>,
}

impl FaultReporter {
    fn report(&self, _error: impl std::fmt::Display) {
        // One complete, content-free record. Repeated I/O failures remain visible in counters
        // without an unbounded stderr flood or a recursive attempt to write the failed log.
        if self.counters.writer_errors.load(Ordering::Relaxed) != 1 {
            return;
        }
        let mut event = self.event.clone();
        event.unix_micros = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_micros();
        event.monotonic_micros += self.started.elapsed().as_micros();
        event.dropped_total = self.counters.dropped_total.load(Ordering::Relaxed);
        event.fields.insert(
            "errorCode",
            FieldValue::Label(SafeLabel::from_static("writer_io")),
        );
        if let Ok(mut encoded) = serde_json::to_vec(&event) {
            encoded.push(b'\n');
            let _ = write_stderr(&encoded);
        }
    }
}
