//! Every ordinary clipboard request runs in a short-lived child of the signed executable.
//! A paste prompt or uncooperative data provider cannot hold the engine's request thread forever.
use crate::{ClipboardOperation, ClipboardResult, EngineError, RequestControl};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    process::{Child, Command, Stdio},
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static IDENTITY: OnceLock<Mutex<(u64, Option<Value>)>> = OnceLock::new();

pub fn clipboard_runtime_status() -> Value {
    let (served, last) = IDENTITY
        .get_or_init(|| Mutex::new((0, None)))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    json!({"served":served,"last":last})
}

#[cfg(target_os = "macos")]
struct ClipboardChild(Option<Child>);
#[cfg(target_os = "macos")]
impl Drop for ClipboardChild {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = std::thread::Builder::new()
                .name("mcu-clipboard-reaper".into())
                .spawn(move || {
                    let _ = child.wait();
                    ACTIVE.fetch_sub(1, Ordering::AcqRel);
                });
        }
    }
}

#[cfg(target_os = "macos")]
fn unknown(operation: &ClipboardOperation, reason: &str) -> EngineError {
    if matches!(
        operation,
        ClipboardOperation::Write { .. } | ClipboardOperation::WriteText { .. }
    ) {
        EngineError::SystemOutcomeUnknown(reason.into())
    } else {
        EngineError::Remote {
            code: "clipboard_failed".into(),
            message: reason.into(),
            outcome: mcu_protocol::Outcome::Error,
        }
    }
}

#[cfg(target_os = "macos")]
fn nonblocking(descriptor: std::os::fd::RawFd) -> Result<(), EngineError> {
    let flags = unsafe { libc::fcntl(descriptor, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(descriptor, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0
    {
        Err(EngineError::InvalidInput("clipboard_pipe_mode".into()))
    } else {
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn responsible_pid(pid: i32) -> Option<i32> {
    // Isolated provenance: native/Capabilities.swift uses the same libSystem responsibility
    // query only as diagnostic readback. Its absence is null, never a claimed identity.
    let symbol = unsafe {
        libc::dlsym(
            libc::RTLD_DEFAULT,
            c"responsibility_get_pid_responsible_for_pid".as_ptr(),
        )
    };
    if symbol.is_null() {
        return None;
    }
    let function: unsafe extern "C" fn(i32) -> i32 = unsafe { std::mem::transmute(symbol) };
    let value = unsafe { function(pid) };
    (value > 0).then_some(value)
}

#[cfg(target_os = "macos")]
pub(crate) fn perform(
    operation: &ClipboardOperation,
    control: &RequestControl,
) -> Result<ClipboardResult, EngineError> {
    use std::os::fd::AsRawFd;
    control.check_before_dispatch()?;
    let payload = serde_json::to_vec(operation)
        .map_err(|_| EngineError::InvalidInput("clipboard_invalid".into()))?;
    if payload.len() > 24 * 1024 * 1024 {
        return Err(EngineError::InvalidInput(
            "clipboard_request_too_large".into(),
        ));
    }
    ACTIVE
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |active| {
            (active < 4).then_some(active + 1)
        })
        .map_err(|_| EngineError::ActionBusy)?;
    let child = match std::env::current_exe().ok().and_then(|executable| {
        Command::new(executable)
            .arg("--clipboard-child")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()
    }) {
        Some(child) => child,
        None => {
            ACTIVE.fetch_sub(1, Ordering::AcqRel);
            return Err(EngineError::InvalidInput(
                "clipboard_helper_unavailable".into(),
            ));
        }
    };
    let pid = i32::try_from(child.id())
        .map_err(|_| EngineError::InvalidInput("clipboard_child_identity".into()))?;
    let responsible = responsible_pid(pid);
    let mut child = ClipboardChild(Some(child));
    let process = child
        .0
        .as_mut()
        .ok_or_else(|| unknown(operation, "clipboard_child_missing"))?;
    let mut input = process
        .stdin
        .take()
        .ok_or_else(|| unknown(operation, "clipboard_child_stdin"))?;
    let mut output = process
        .stdout
        .take()
        .ok_or_else(|| unknown(operation, "clipboard_child_stdout"))?;
    nonblocking(input.as_raw_fd())?;
    nonblocking(output.as_raw_fd())?;
    let deadline = Instant::now() + Duration::from_secs(5);
    let check = || -> Result<(), EngineError> {
        control.check_before_dispatch().map_err(|error| {
            if matches!(
                operation,
                ClipboardOperation::Write { .. } | ClipboardOperation::WriteText { .. }
            ) {
                unknown(operation, error.code())
            } else {
                error
            }
        })?;
        if Instant::now() >= deadline {
            return Err(unknown(operation, "clipboard_helper_timeout"));
        }
        Ok(())
    };
    let mut offset = 0;
    while offset < payload.len() {
        check()?;
        match input.write(&payload[offset..]) {
            Ok(0) => return Err(unknown(operation, "clipboard_helper_closed")),
            Ok(count) => offset += count,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                std::thread::sleep(Duration::from_millis(5))
            }
            Err(_) => return Err(unknown(operation, "clipboard_helper_write")),
        }
    }
    drop(input);
    let mut response = Vec::new();
    loop {
        check()?;
        let mut bytes = [0u8; 65536];
        match output.read(&mut bytes) {
            Ok(0) => break,
            Ok(count) => {
                response.extend_from_slice(&bytes[..count]);
                if response.len() > 32 * 1024 * 1024 {
                    return Err(unknown(operation, "clipboard_response_too_large"));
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
            Err(_) => return Err(unknown(operation, "clipboard_helper_read")),
        }
    }
    check()?;
    let response: Value = serde_json::from_slice(&response)
        .map_err(|_| unknown(operation, "clipboard_helper_invalid_reply"))?;
    if response["ok"] != true {
        let code = response["code"].as_str().unwrap_or("clipboard_failed");
        let message = response["message"]
            .as_str()
            .unwrap_or("Clipboard helper failed");
        let outcome = serde_json::from_value(response["outcome"].clone())
            .unwrap_or(mcu_protocol::Outcome::Error);
        return Err(EngineError::Remote {
            code: code.into(),
            message: message.into(),
            outcome,
        });
    }
    let mut result: ClipboardResult = serde_json::from_value(response["result"].clone())
        .map_err(|_| unknown(operation, "clipboard_helper_invalid_result"))?;
    let bundle = objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(
        std::process::id() as i32,
    )
    .and_then(|app| app.bundleIdentifier())
    .map(|bundle| bundle.to_string());
    let operation_label = match operation {
        ClipboardOperation::Read => "read",
        ClipboardOperation::ReadText => "readText",
        ClipboardOperation::Write { .. } => "write",
        ClipboardOperation::WriteText { .. } => "writeText",
    };
    let identity = json!({"workerPid":std::process::id(),"childPid":pid,"responsiblePid":responsible,"bundleId":bundle});
    let mut last = identity.clone();
    last["operation"] = json!(operation_label);
    let mut state = IDENTITY
        .get_or_init(|| Mutex::new((0, None)))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    state.0 += 1;
    state.1 = Some(last);
    drop(state);
    result.identity = Some(identity);
    Ok(result)
}

/// Early native executable mode. No app/runtime initialization, disk writes, or diagnostic data.
pub fn clipboard_child() -> i32 {
    #[cfg(target_os = "macos")]
    {
        unsafe {
            libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        }
        let _ = std::thread::Builder::new()
            .name("mcu-clipboard-watchdog".into())
            .spawn(|| {
                std::thread::sleep(Duration::from_secs(5));
                unsafe {
                    libc::_exit(1);
                }
            });
        objc2::rc::autoreleasepool(|_| {
            let mut bytes = Vec::new();
            let input = std::io::stdin()
                .take(24 * 1024 * 1024 + 1)
                .read_to_end(&mut bytes);
            let response = if input.is_err() || bytes.len() > 24 * 1024 * 1024 {
                json!({"ok":false,"code":"clipboard_invalid","message":"Invalid clipboard request","outcome":"error"})
            } else {
                match serde_json::from_slice::<ClipboardOperation>(&bytes) {
                    Err(_) => {
                        json!({"ok":false,"code":"clipboard_invalid","message":"Invalid clipboard request","outcome":"error"})
                    }
                    Ok(operation) => match crate::native_clipboard::perform(
                        &operation,
                        &RequestControl::unbounded(),
                    ) {
                        Ok(result) => json!({"ok":true,"result":result}),
                        Err(error) => {
                            json!({"ok":false,"code":error.code(),"message":error.to_string(),"outcome":error.outcome()})
                        }
                    },
                }
            };
            if let Ok(encoded) = serde_json::to_vec(&response) {
                let _ = std::io::stdout().write_all(&encoded);
            }
            i32::from(response["ok"] != true)
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        1
    }
}
