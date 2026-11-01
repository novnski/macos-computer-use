// All AppKit work below is performed by fixed Objective-C @try/@catch operations; only
// bounded POD values cross into Rust. No Rust frame is ever inside an exception frame.
#[repr(C)]
struct InventoryNativeError { raised: i32, name: [u8; 128], reason: [u8; 512] }
#[repr(C)]
struct InventoryNativeApp {
    pid: i32, policy: i32, terminated: i32, active: i32,
    has_name: i32, has_bundle: i32, has_path: i32,
    name: [u8; 4097], bundle: [u8; 2049], path: [u8; 4097],
}
struct InventoryApp {
    pid: i32, policy: i32, terminated: bool, active: bool,
    name: Option<String>, bundle: Option<String>, path: Option<String>,
}
struct InventoryWorkspace {
    pids: Vec<i32>, front: Option<i32>, raw: Option<InventoryApp>, raw_count: usize,
}
unsafe extern "C" {
    fn mcu_inventory_pid(pid: i32, out: *mut InventoryNativeApp, inject: i32,
                         error: *mut InventoryNativeError) -> i32;
    fn mcu_inventory_workspace(pids: *mut i32, capacity: u32, count: *mut u32,
        front: *mut i32, requested: i32, raw: *mut InventoryNativeApp, raw_count: *mut u32,
        inject: i32, error: *mut InventoryNativeError) -> i32;
    fn mcu_inventory_bundle(bundle: *const std::ffi::c_char, pids: *mut i32, capacity: u32,
        count: *mut u32, inject: i32, error: *mut InventoryNativeError) -> i32;
}
fn inventory_native_error(error: &InventoryNativeError) -> EngineError {
    let text = |bytes: &[u8]| String::from_utf8_lossy(&bytes[..bytes.iter().position(|b| *b == 0).unwrap_or(bytes.len())]).into_owned();
    let name = text(&error.name);
    let reason = text(&error.reason);
    EngineError::Structured { code: "native_exception".into(),
        message: format!("Internal Objective-C exception in application inventory: {name}: {reason}"),
        details: serde_json::json!({"exception":name,"reason":reason,"method":"application_inventory","outcome":"unknown"}) }
}
fn inventory_native_result(status: i32, error: &InventoryNativeError) -> Result<bool, EngineError> {
    match status {
        1 if error.raised == 0 => Ok(true),
        0 if error.raised == 0 => Ok(false),
        -2 if error.raised != 0 => Err(inventory_native_error(error)),
        _ => Err(inventory_app_error("application inventory AppKit read is unavailable or incomplete")),
    }
}
fn inventory_decode(raw: &InventoryNativeApp) -> Result<InventoryApp, EngineError> {
    let text = |bytes: &[u8], present: i32| -> Result<Option<String>, EngineError> {
        if present == 0 { return Ok(None); }
        if present != 1 { return Err(inventory_app_error("application inventory string marker is invalid")); }
        let end = bytes.iter().position(|byte| *byte == 0)
            .ok_or_else(|| inventory_app_error("application inventory string is unterminated"))?;
        let value = std::str::from_utf8(&bytes[..end])
            .map_err(|_| inventory_app_error("application inventory string is not UTF-8"))?;
        Ok(Some(value.to_owned()))
    };
    if ![0, 1].contains(&raw.active) || ![0, 1].contains(&raw.terminated) {
        return Err(inventory_app_error("application inventory state is invalid"));
    }
    Ok(InventoryApp { pid: raw.pid, policy: raw.policy, terminated: raw.terminated == 1,
        active: raw.active == 1, name: text(&raw.name, raw.has_name)?,
        bundle: text(&raw.bundle, raw.has_bundle)?, path: text(&raw.path, raw.has_path)? })
}
fn inventory_appkit_pid(pid: i32, inject: bool) -> Result<Option<InventoryApp>, EngineError> {
    let mut raw: InventoryNativeApp = unsafe { std::mem::zeroed() };
    let mut error: InventoryNativeError = unsafe { std::mem::zeroed() };
    // SAFETY: both out values are writable POD, and the ObjC boundary catches exceptions.
    let status = unsafe { mcu_inventory_pid(pid, &mut raw, inject as i32, &mut error) };
    if !inventory_native_result(status, &error)? { return Ok(None); }
    inventory_decode(&raw).map(Some)
}
fn inventory_appkit_workspace(requested: i32, inject: bool) -> Result<InventoryWorkspace, EngineError> {
    let mut pids = vec![0_i32; 4096]; let mut count = 0; let mut front = 0;
    let mut raw: InventoryNativeApp = unsafe { std::mem::zeroed() };
    let mut raw_count = 0; let mut error: InventoryNativeError = unsafe { std::mem::zeroed() };
    // SAFETY: all buffers are bounded writable POD and stay alive for this fixed operation.
    let status = unsafe { mcu_inventory_workspace(pids.as_mut_ptr(), pids.len() as u32, &mut count,
        &mut front, requested, &mut raw, &mut raw_count, inject as i32, &mut error) };
    if !inventory_native_result(status, &error)? || count as usize > pids.len() {
        return Err(inventory_app_error("workspace application inventory is unavailable"));
    }
    pids.truncate(count as usize);
    Ok(InventoryWorkspace { pids, front: (front > 0).then_some(front),
        raw: if raw_count > 0 { Some(inventory_decode(&raw)?) } else { None }, raw_count: raw_count as usize })
}
fn inventory_appkit_bundle(bundle: &str, inject: bool) -> Result<Vec<i32>, EngineError> {
    let bundle = std::ffi::CString::new(bundle)
        .map_err(|_| inventory_app_error("application bundle identifier is invalid"))?;
    let mut pids = vec![0_i32; 4096]; let mut count = 0;
    let mut error: InventoryNativeError = unsafe { std::mem::zeroed() };
    // SAFETY: the CString and bounded writable POD buffers live through the fixed operation.
    let status = unsafe { mcu_inventory_bundle(bundle.as_ptr(), pids.as_mut_ptr(), pids.len() as u32,
        &mut count, inject as i32, &mut error) };
    if !inventory_native_result(status, &error)? || count as usize > pids.len() {
        return Err(inventory_app_error("bundle application inventory is unavailable"));
    }
    pids.truncate(count as usize);
    Ok(pids)
}
// Enabled only by an already-validated private VM probe. Normal public errors remain generic.
std::thread_local! {
    static INVENTORY_IDENTITY_DIAG: std::cell::Cell<(bool, &'static str)> = const {
        std::cell::Cell::new((false, "none"))
    };
}
struct InventoryIdentityDiagnosticScope((bool, &'static str));
impl InventoryIdentityDiagnosticScope {
    fn new(enabled: bool) -> Self {
        Self(INVENTORY_IDENTITY_DIAG.with(|state| state.replace((enabled, "setup"))))
    }
}
impl Drop for InventoryIdentityDiagnosticScope {
    fn drop(&mut self) { INVENTORY_IDENTITY_DIAG.with(|state| state.set(self.0)); }
}
fn inventory_identity_diagnostic_origin(origin: &'static str) {
    INVENTORY_IDENTITY_DIAG.with(|state| {
        let (enabled, _) = state.get();
        if enabled { state.set((true, origin)); }
    });
}
fn inventory_birth_failure(pid: i32, stage: &'static str, returned: i32, expected: i32,
                           errno: Option<i32>, raw: Option<&libc::proc_bsdinfo>) -> EngineError {
    let (enabled, origin) = INVENTORY_IDENTITY_DIAG.with(std::cell::Cell::get);
    if !enabled { return inventory_app_error("running application identity is unavailable"); }

    // These are subsequent, passive samples; neither is used as the missing birth identity.
    let candidate = inventory_appkit_pid(pid, false).ok().flatten();
    let mut short = std::mem::MaybeUninit::<libc::proc_bsdshortinfo>::zeroed();
    unsafe { *libc::__error() = 0; }
    // SAFETY: buffer and byte length exactly match the public short BSD info ABI.
    let short_len = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDT_SHORTBSDINFO, 0,
        short.as_mut_ptr().cast(), std::mem::size_of::<libc::proc_bsdshortinfo>() as i32) };
    let short_errno = if short_len <= 0 { std::io::Error::last_os_error().raw_os_error() } else { None };
    let short_info = if short_len == std::mem::size_of::<libc::proc_bsdshortinfo>() as i32 {
        let value = unsafe { short.assume_init() };
        Some(serde_json::json!({"pid":value.pbsi_pid,"uid":value.pbsi_uid,"status":value.pbsi_status,"flags":value.pbsi_flags}))
    } else { None };
    unsafe { *libc::__error() = 0; }
    // SAFETY: signal zero checks liveness/permission without delivering a signal.
    let kill_result = unsafe { libc::kill(pid, 0) };
    let kill_errno = if kill_result != 0 { std::io::Error::last_os_error().raw_os_error() } else { None };
    let observed = raw.map(|value| serde_json::json!({"pid":value.pbi_pid,"uid":value.pbi_uid,
        "status":value.pbi_status,"startSeconds":value.pbi_start_tvsec,"startMicroseconds":value.pbi_start_tvusec}));
    let appkit = candidate.as_ref().map(|app| serde_json::json!({"pid":app.pid,"policy":app.policy,
        "terminated":app.terminated,"hasBundleId":app.bundle.as_ref().is_some_and(|id| !id.is_empty()),
        "hasBundlePath":app.path.as_ref().is_some_and(|path| !path.is_empty()),
        "recognizedSystemUi":inventory_system_ui(app.bundle.as_deref())}));
    EngineError::Structured { code: "application_discovery_failed".into(),
        message: "native application discovery failed: running application identity is unavailable".into(),
        details: serde_json::json!({"outcome":"error","replay":false,"diagnostic":{
            "site":"inventory_process_started_initial_or_recheck","origin":origin,"pid":pid,"stage":stage,
            "procPidInfo":{"returnedBytes":returned,"expectedBytes":expected,"errno":errno,"observed":observed},
            "afterFailure":{"appkitSample":"resampled","appkit":appkit,
                "shortBsd":{"returnedBytes":short_len,"expectedBytes":std::mem::size_of::<libc::proc_bsdshortinfo>(),"errno":short_errno,"value":short_info},
                "killZero":{"result":kill_result,"errno":kill_errno},"callerEffectiveUid":unsafe { libc::geteuid() }}}}) }
}

// Do not call input_process_started here: its fallback performs unguarded AppKit reads.
fn inventory_process_started(pid: i32) -> Result<u64, EngineError> {
    let mut raw = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
    let expected = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    unsafe { *libc::__error() = 0; }
    // SAFETY: proc_pidinfo writes at most the size of the writable proc_bsdinfo buffer.
    let length = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, raw.as_mut_ptr().cast(), expected) };
    // errno is meaningful only for a failed call and is captured before any further API call.
    let errno = if length <= 0 { std::io::Error::last_os_error().raw_os_error() } else { None };
    if length != expected {
        return Err(inventory_birth_failure(pid, "proc_pidinfo_return", length, expected, errno, None));
    }
    let raw = unsafe { raw.assume_init() };
    if raw.pbi_pid != pid as u32 {
        return Err(inventory_birth_failure(pid, "pid_mismatch", length, expected, None, Some(&raw)));
    }
    raw.pbi_start_tvsec.checked_mul(1_000_000).and_then(|seconds| seconds.checked_add(raw.pbi_start_tvusec))
        .filter(|started| *started > 0)
        .ok_or_else(|| inventory_birth_failure(pid, "invalid_or_overflow_birth", length, expected, None, Some(&raw)))
}
