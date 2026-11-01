//! VM E2E caller of the unchanged public EngineSocketClient; never part of a product binary.
use std::{io::Write, path::PathBuf, time::Duration};

use mcu_engine::{
    EngineRequest, EngineResponse, EngineService, EngineSocketClient, RequestControl,
};
use mcu_protocol::TraceContext;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Call {
    socket: PathBuf,
    session: String,
    request: EngineRequest,
    max_frame_bytes: Option<usize>,
    #[serde(default)]
    preflight_pid: Option<i32>,
}

fn in_vm() -> bool {
    #[cfg(target_os = "macos")]
    {
        let mut present = 0_i32;
        let mut length = size_of_val(&present);
        // SAFETY: this reads a fixed-size public sysctl, without changing system state.
        std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() == Ok("1")
            && unsafe {
                libc::sysctlbyname(
                    c"kern.hv_vmm_present".as_ptr(),
                    (&raw mut present).cast(),
                    &raw mut length,
                    std::ptr::null_mut(),
                    0,
                )
            } == 0
            && present == 1
    }
    #[cfg(not(target_os = "macos"))]
    false
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if !in_vm() {
        return Err("RM-044 transport fixture runs only inside the test VM".into());
    }
    let mut input = String::new();
    std::io::stdin().read_line(&mut input)?;
    let call: Call = serde_json::from_str(&input)?;
    let session = call.session.clone();
    let control =
        RequestControl::with_timeout_for_session(Duration::from_secs(15), session.clone());
    let cancellation = control.clone();
    // This thread reads only the test runner's pipe. The product request stays on the main thread.
    std::thread::spawn(move || {
        let mut command = String::new();
        if std::io::stdin().read_line(&mut command).is_ok() && command.trim() == "cancel" {
            cancellation.cancel();
        }
    });
    let client = EngineSocketClient::with_limits(
        call.socket,
        Duration::from_secs(15),
        call.max_frame_bytes.unwrap_or(2 * 1024 * 1024),
    );
    let mut request = call.request;
    if let Some(pid) = call.preflight_pid {
        // This direct-driver case owns both its session and the system authority. Never reuse
        // a same-name authority read by the parent process.
        let registered = client.handle_controlled(
            EngineRequest::SessionConnected,
            TraceContext::root(),
            control.clone(),
        )?;
        if !matches!(registered, EngineResponse::SessionConnected) {
            return Err("session enrollment mismatch".into());
        }
        let read: EngineRequest = serde_json::from_value(
            serde_json::json!({"method":"system_read","kind":"app","target":{"kind":"pid","pid":pid}}),
        )?;
        let snapshot =
            match client.handle_controlled(read, TraceContext::root(), control.clone())? {
                EngineResponse::SystemRead(snapshot) if !snapshot.truncated => snapshot,
                _ => return Err("system authority preflight failed".into()),
            };
        let id = snapshot.observation_id.ok_or("system authority missing")?;
        match &mut request {
            EngineRequest::SystemAction(options) => options.observation_id = id,
            _ => return Err("preflight only supports system actions".into()),
        }
    }
    let trace = TraceContext::root();
    let trace_id = trace.trace_id.0.to_string();
    let mut result = match client.handle_controlled(request, trace, control) {
        Ok(data) => serde_json::json!({"ok": true, "data": data}),
        Err(error) => serde_json::json!({"ok": false, "error": {
            "code": error.code(), "outcome": error.outcome(), "message": error.to_string(),
        }}),
    };
    result["traceId"] = serde_json::json!(trace_id);
    if call.preflight_pid.is_some() {
        let budget = Duration::from_millis(200);
        let cleanup = client.with_request_timeout(budget).handle_controlled(
            EngineRequest::SessionDisconnected,
            TraceContext::root(),
            RequestControl::with_timeout_for_session(budget, session),
        );
        result["sessionCleanupAcknowledged"] =
            serde_json::json!(matches!(cleanup, Ok(EngineResponse::SessionDisconnected)));
    }
    println!("{result}");
    std::io::stdout().flush()?;
    Ok(())
}
