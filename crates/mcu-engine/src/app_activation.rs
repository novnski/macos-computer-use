//! Native frontmost-process readback and activation. The focus guard owns when restoration is allowed.
use accessibility::{AXUIElement, AXUIElementAttributes};
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use std::{sync::OnceLock, time::Duration};

#[repr(C)]
struct ProcessSerialNumber {
    high: u32,
    low: u32,
}

type GetFrontProcess = unsafe extern "C" fn(*mut ProcessSerialNumber) -> i32;
type GetProcessPid = unsafe extern "C" fn(*const ProcessSerialNumber, *mut i32) -> i32;
static FRONT_FUNCTIONS: OnceLock<Option<(GetFrontProcess, GetProcessPid)>> = OnceLock::new();
type GetProcessForPid = unsafe extern "C" fn(i32, *mut ProcessSerialNumber) -> i32;
type SetFrontProcess = unsafe extern "C" fn(*mut ProcessSerialNumber, u32, u32) -> i32;
static ACTIVATE_FUNCTIONS: OnceLock<Option<(GetProcessForPid, SetFrontProcess)>> = OnceLock::new();

pub(crate) fn activate_pid(pid: i32) -> (bool, String) {
    let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) else {
        return (false, "previous_app_unavailable".to_string());
    };
    let mut method = "activate".to_string();
    app.activateWithOptions(NSApplicationActivationOptions::empty());
    std::thread::sleep(Duration::from_millis(150));
    if frontmost_pid() != Some(pid) {
        method = "accessibility_frontmost".to_string();
        let root = AXUIElement::application(pid);
        let _ = root.set_frontmost(true);
        std::thread::sleep(Duration::from_millis(150));
    }
    if frontmost_pid() != Some(pid) && activate_window_server(pid) {
        method = "window_server_front_process".to_string();
        std::thread::sleep(Duration::from_millis(150));
    }
    (frontmost_pid() == Some(pid), method)
}

fn activation_functions() -> &'static Option<(GetProcessForPid, SetFrontProcess)> {
    ACTIVATE_FUNCTIONS.get_or_init(|| {
        // Provenance: the legacy worker's isolated FrontProcess fallback and the public yabai /
        // AeroSpace integrations use these Process Manager and SkyLight symbols on macOS.
        // SAFETY: names are static C strings and null results are rejected.
        let lookup = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"GetProcessForPID".as_ptr()) };
        // SAFETY: same as above.
        let front = unsafe {
            libc::dlsym(
                libc::RTLD_DEFAULT,
                c"_SLPSSetFrontProcessWithOptions".as_ptr(),
            )
        };
        if lookup.is_null() || front.is_null() {
            None
        } else {
            // SAFETY: dlsym returned the named functions and null was rejected.
            Some(unsafe {
                (
                    std::mem::transmute::<*mut std::ffi::c_void, GetProcessForPid>(lookup),
                    std::mem::transmute::<*mut std::ffi::c_void, SetFrontProcess>(front),
                )
            })
        }
    })
}

fn activate_window_server(pid: i32) -> bool {
    let functions = activation_functions();
    let Some((lookup, set_front)) = functions else {
        return false;
    };
    let mut serial = ProcessSerialNumber { high: 0, low: 0 };
    // SAFETY: serial is valid writable storage; the returned PSN is passed directly to SkyLight.
    (unsafe { lookup(pid, &raw mut serial) }) == 0
        // SAFETY: set_front receives the PSN initialized above and documented option values.
        && (unsafe { set_front(&raw mut serial, 0, 0x200) }) == 0
}

pub(crate) fn window_server_frontmost_pid() -> Option<i32> {
    let functions = FRONT_FUNCTIONS.get_or_init(|| {
        // SAFETY: names are static C strings; successful symbols have the Process Manager/window
        // server signatures used by AppKit-era callers.
        let front = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"_SLPSGetFrontProcess".as_ptr()) };
        // SAFETY: same as above.
        let pid = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"GetProcessPID".as_ptr()) };
        if front.is_null() || pid.is_null() {
            None
        } else {
            // SAFETY: dlsym returned the named functions and null was rejected.
            Some(unsafe {
                (
                    std::mem::transmute::<*mut std::ffi::c_void, GetFrontProcess>(front),
                    std::mem::transmute::<*mut std::ffi::c_void, GetProcessPid>(pid),
                )
            })
        }
    });
    if let Some((get_front, get_pid)) = functions {
        let mut serial = ProcessSerialNumber { high: 0, low: 0 };
        let mut pid = 0_i32;
        // SAFETY: both functions receive valid writable/readable pointers for this call.
        if unsafe { get_front(&raw mut serial) } == 0
            && unsafe { get_pid(&raw const serial, &raw mut pid) } == 0
            && pid > 0
        {
            return Some(pid);
        }
    }
    None
}

pub(crate) fn frontmost_pid() -> Option<i32> {
    window_server_frontmost_pid().or_else(|| {
        NSWorkspace::sharedWorkspace()
            .frontmostApplication()
            .map(|app| app.processIdentifier())
    })
}

pub(crate) fn has_front_process_fallback() -> bool {
    activation_functions().is_some()
}
