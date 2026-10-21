//! VM E2E caller of the unchanged public EngineSocketClient; never part of a product binary.
use std::{io::Write, path::PathBuf, time::Duration};

use mcu_engine::{EngineRequest, EngineService, EngineSocketClient, RequestControl};
use mcu_protocol::TraceContext;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Call {
    socket: PathBuf,
    session: String,
    request: EngineRequest,
    max_frame_bytes: Option<usize>,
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
    let control = RequestControl::with_timeout_for_session(Duration::from_secs(15), call.session);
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
    let trace = TraceContext::root();
    let trace_id = trace.trace_id.0.to_string();
    let mut result = match client.handle_controlled(call.request, trace, control) {
        Ok(data) => serde_json::json!({"ok": true, "data": data}),
        Err(error) => serde_json::json!({"ok": false, "error": {
            "code": error.code(), "outcome": error.outcome(), "message": error.to_string(),
        }}),
    };
    result["traceId"] = serde_json::json!(trace_id);
    println!("{result}");
    std::io::stdout().flush()?;
    Ok(())
}
