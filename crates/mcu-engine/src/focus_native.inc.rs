#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightListenEventAccess() -> bool;
}

fn push_event(state: &mut State, event: FocusGuardEvent) {
    *state.counts.entry(event.kind.clone()).or_default() += 1;
    state.last_event_at = Some(chrono::Utc::now().to_rfc3339());
    if let Some(target) = state.targets.get(&event.target_pid) {
        for session in &target.sessions {
            let pending = state.pending_events.entry(session.clone()).or_default();
            pending.push(legacy_focus_event(&event));
            if pending.len() > 50 {
                pending.drain(..pending.len() - 50);
            }
        }
    }
    state.events.push(event);
    if state.events.len() > 50 {
        state.events.drain(..state.events.len() - 50);
    }
}

fn user_input_recent() -> bool {
    [1_u32, 3, 12, 22, 25, 29, 30, 31, 32]
        .into_iter()
        .any(|event_type| {
            // SAFETY: this is a read-only CoreGraphics HID event-age query.
            (unsafe { CGEventSourceSecondsSinceLastEventType(1, event_type) })
                < USER_INPUT_WINDOW_SECONDS
        })
}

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
