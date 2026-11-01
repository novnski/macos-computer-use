//! The signed executable re-execs this mode; original clipboard bytes never leave the child.
use crate::{ClipboardItem, EngineError, RequestControl};
use serde::{Deserialize, Serialize};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

#[derive(Serialize, Deserialize)]
struct LeaseRequest {
    items: Vec<ClipboardItem>,
}

pub(crate) struct PasteboardLease {
    child: Child,
    input: Option<ChildStdin>,
    events: mpsc::Receiver<serde_json::Value>,
    finished: bool,
}

impl PasteboardLease {
    pub(crate) fn begin(
        items: Vec<ClipboardItem>,
        control: &RequestControl,
    ) -> Result<Self, EngineError> {
        control.check_after_dispatch()?;
        let executable = std::env::current_exe()
            .map_err(|_| EngineError::SystemOutcomeUnknown("paste_child_path".into()))?;
        let mut child = Command::new(executable)
            .arg("--pasteboard-lease-child")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| EngineError::SystemOutcomeUnknown("paste_child_spawn".into()))?;
        let input = child
            .stdin
            .take()
            .ok_or_else(|| EngineError::SystemOutcomeUnknown("paste_child_stdin".into()))?;
        let output = child
            .stdout
            .take()
            .ok_or_else(|| EngineError::SystemOutcomeUnknown("paste_child_stdout".into()))?;
        let (sender, events) = mpsc::sync_channel(8);
        std::thread::Builder::new()
            .name("mcu-pasteboard-events".into())
            .spawn(move || {
                for line in BufReader::new(output).lines().take(8) {
                    let Ok(line) = line else { break };
                    if line.len() > 4096 {
                        break;
                    }
                    let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) else {
                        break;
                    };
                    if sender.send(value).is_err() {
                        break;
                    }
                }
            })
            .map_err(|_| EngineError::SystemOutcomeUnknown("paste_event_reader".into()))?;
        let mut lease = Self {
            child,
            input: Some(input),
            events,
            finished: false,
        };
        let mut payload = serde_json::to_vec(&LeaseRequest { items })
            .map_err(|_| EngineError::SystemOutcomeUnknown("paste_payload".into()))?;
        payload.push(b'\n');
        let input = lease
            .input
            .as_mut()
            .ok_or_else(|| EngineError::SystemOutcomeUnknown("paste_child_closed".into()))?;
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            let descriptor = input.as_raw_fd();
            let flags = unsafe { libc::fcntl(descriptor, libc::F_GETFL) };
            if flags < 0
                || unsafe { libc::fcntl(descriptor, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0
            {
                return Err(EngineError::SystemOutcomeUnknown(
                    "paste_child_pipe_mode".into(),
                ));
            }
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut offset = 0;
        while offset < payload.len() {
            control.check_after_dispatch()?;
            if Instant::now() >= deadline {
                return Err(EngineError::SystemOutcomeUnknown(
                    "paste_child_write_timeout".into(),
                ));
            }
            match input.write(&payload[offset..]) {
                Ok(0) => {
                    return Err(EngineError::SystemOutcomeUnknown(
                        "paste_child_write_closed".into(),
                    ));
                }
                Ok(written) => offset += written,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                    ) =>
                {
                    std::thread::sleep(Duration::from_millis(5))
                }
                Err(_) => {
                    return Err(EngineError::SystemOutcomeUnknown(
                        "paste_child_write".into(),
                    ));
                }
            }
        }
        loop {
            control.check_after_dispatch()?;
            if Instant::now() >= deadline {
                return Err(EngineError::SystemOutcomeUnknown(
                    "paste_child_timeout".into(),
                ));
            }
            match lease.events.recv_timeout(Duration::from_millis(20)) {
                Ok(event) if event["event"] == "ready" => return Ok(lease),
                Ok(_) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(EngineError::SystemOutcomeUnknown(
                        "paste_clipboard_not_ready".into(),
                    ));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }

    pub(crate) fn check_active(&mut self) -> Result<(), EngineError> {
        match self.events.try_recv() {
            Ok(_) | Err(mpsc::TryRecvError::Disconnected) => Err(
                EngineError::SystemOutcomeUnknown("clipboard_lease_replaced_or_expired".into()),
            ),
            Err(mpsc::TryRecvError::Empty) => {
                if self.child.try_wait().ok().flatten().is_some() {
                    Err(EngineError::SystemOutcomeUnknown(
                        "clipboard_lease_ended".into(),
                    ))
                } else {
                    Ok(())
                }
            }
        }
    }

    pub(crate) fn finish(mut self) -> String {
        self.restore()
    }

    fn restore(&mut self) -> String {
        if self.finished {
            return "unknown".into();
        }
        self.finished = true;
        drop(self.input.take());
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut restoration = "unknown".to_string();
        while Instant::now() < deadline {
            match self.events.recv_timeout(Duration::from_millis(20)) {
                Ok(value) if value["event"] == "finished" => {
                    restoration = value["restoration"].as_str().unwrap_or("unknown").into();
                    break;
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        // EOF already transferred restoration responsibility to the child. Do not kill it while
        // it may still be restoring; its own bounded watchdog exits without parent cooperation.
        let _ = self.child.try_wait();
        restoration
    }
}

impl Drop for PasteboardLease {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.restore();
        }
    }
}

/// Early executable mode. Call before constructing any app/runtime. No content goes to disk.
pub fn clipboard_lease_child() -> i32 {
    #[cfg(target_os = "macos")]
    {
        objc2::rc::autoreleasepool(|_| child_run())
    }
    #[cfg(not(target_os = "macos"))]
    {
        1
    }
}

#[cfg(target_os = "macos")]
fn emit(event: serde_json::Value) {
    if let Ok(mut bytes) = serde_json::to_vec(&event) {
        bytes.push(b'\n');
        let _ = std::io::stdout().write_all(&bytes);
    }
}

#[cfg(target_os = "macos")]
fn child_run() -> i32 {
    use objc2::rc::Retained;
    use objc2_app_kit::{NSPasteboard, NSPasteboardItem};
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }
    let board = NSPasteboard::generalPasteboard();
    let control = RequestControl::with_timeout(Duration::from_secs(3));
    let mut input = BufReader::new(std::io::stdin());
    let flags = unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_GETFL) };
    if flags < 0
        || unsafe { libc::fcntl(libc::STDIN_FILENO, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0
    {
        emit(serde_json::json!({"event":"error","code":"paste_stdin_mode"}));
        return 1;
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut payload = Vec::new();
    loop {
        if Instant::now() >= deadline || payload.len() > 24 * 1024 * 1024 {
            emit(serde_json::json!({"event":"error","code":"paste_payload_timeout_or_limit"}));
            return 1;
        }
        let mut bytes = [0u8; 8192];
        match input.read(&mut bytes) {
            Ok(0) => return 1,
            Ok(count) => {
                payload.extend_from_slice(&bytes[..count]);
                if let Some(newline) = payload.iter().position(|byte| *byte == b'\n') {
                    payload.truncate(newline);
                    break;
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                std::thread::sleep(Duration::from_millis(5))
            }
            Err(_) => return 1,
        }
    }
    let line = match String::from_utf8(payload) {
        Ok(line) => line,
        Err(_) => {
            emit(serde_json::json!({"event":"error","code":"paste_payload_invalid"}));
            return 1;
        }
    };
    let request = match serde_json::from_str::<LeaseRequest>(&line) {
        Ok(value) => value,
        Err(_) => {
            emit(serde_json::json!({"event":"error","code":"paste_payload_invalid"}));
            return 1;
        }
    };
    let mut written = None;
    let mut original: Vec<Retained<NSPasteboardItem>> = Vec::new();
    let action = (|| -> Result<(), EngineError> {
        let objects = crate::native_clipboard::prepare(&request.items)?;
        let initial = board.changeCount();
        crate::native_clipboard::refuse_denied(&board)?;
        let mut total = 0usize;
        if let Some(items) = board.pasteboardItems() {
            if items.len() > 64 {
                return Err(EngineError::InvalidInput(
                    "clipboard_backup_item_limit".into(),
                ));
            }
            for item in items.iter() {
                let types = item.types();
                if types.len() > 256 {
                    return Err(EngineError::InvalidInput(
                        "clipboard_backup_type_limit".into(),
                    ));
                }
                let copy = NSPasteboardItem::new();
                for kind in types.iter() {
                    let bytes = item.dataForType(&kind).ok_or_else(|| {
                        EngineError::InvalidInput("clipboard_backup_unreadable".into())
                    })?;
                    total = total.saturating_add(bytes.len());
                    if total > 16 * 1024 * 1024 || !copy.setData_forType(&bytes, &kind) {
                        return Err(EngineError::InvalidInput("clipboard_backup_failed".into()));
                    }
                }
                original.push(copy);
            }
        }
        if board.changeCount() != initial {
            return Err(EngineError::InvalidInput(
                "clipboard_changed_during_backup".into(),
            ));
        }
        // After a clear even a failed write must restore only while this child remains owner.
        board.clearContents();
        written = Some(board.changeCount());
        let published = crate::native_clipboard::write(&board, &objects, &control);
        written = Some(board.changeCount());
        published?;
        emit(serde_json::json!({"event":"ready"}));
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if board.changeCount() != written.unwrap_or(-1) || Instant::now() >= deadline {
                break;
            }
            let mut descriptor = libc::pollfd {
                fd: libc::STDIN_FILENO,
                events: libc::POLLIN | libc::POLLHUP,
                revents: 0,
            };
            let result = unsafe { libc::poll(&raw mut descriptor, 1, 20) };
            if result > 0 {
                let mut byte = [0u8; 1];
                if input.read(&mut byte).unwrap_or(0) == 0 {
                    break;
                }
            } else if result < 0
                && std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR)
            {
                break;
            }
        }
        Ok(())
    })();
    if action.is_err() {
        emit(serde_json::json!({"event":"error","code":"clipboard_lease_failed"}));
    }
    let restoration = if let Some(count) = written {
        if board.changeCount() != count {
            "preserved_new_owner"
        } else if crate::native_clipboard::write(&board, &original, &RequestControl::unbounded())
            .is_ok()
        {
            "restored"
        } else {
            "restore_failed"
        }
    } else {
        "unchanged"
    };
    emit(serde_json::json!({"event":"finished","restoration":restoration}));
    i32::from(action.is_err())
}
