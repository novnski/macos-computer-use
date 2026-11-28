#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGEventSourceCounterForEventType(state: i32, event_type: u32) -> u32;
}
/// Every HID event except null events, which macOS 27 counts with no input at all: traces show
/// all and null rising together while all 16 input types stay 0. Everything else still counts,
/// including gesture types no list names. An unstable null read is retried, so a null event
/// between the two reads cannot cancel out a real one.
fn desktop_hardware_generation() -> u32 {
    let read = |event_type| unsafe { CGEventSourceCounterForEventType(1, event_type) };
    let mut null = read(0);
    let mut all = read(u32::MAX);
    for _ in 0..3 {
        let confirmed = read(0);
        if confirmed == null {
            break;
        }
        null = confirmed;
        all = read(u32::MAX);
    }
    all.wrapping_sub(null)
}

/// The retained remote window proxy moves from capture to the focus-poll/lease-cleanup thread.
/// Access remains serialized by the captured baseline’s mutex.
struct DesktopFocusWindow(AXUIElement);

// SAFETY: AXUIElement is a retained CoreFoundation proxy to another process, not an NSWindow,
// AppKit object, observer or run-loop source. Exclusive ownership of this remote proxy may
// move between threads, including its final CFRelease. It is moved into one Mutex
// immediately after capture; every read, timeout change and AXRaise uses that mutex's guard.
// No Sync implementation is provided: concurrent access to the bare proxy is not authorized.
unsafe impl Send for DesktopFocusWindow {}

/// Immutable process/window/Space identity captured before an agent target can activate.
/// The guard shares this whole snapshot. A lease borrows it when validating a restore.
pub(crate) struct DesktopSpaceBaseline {
    identity: super::system::AppIdentity,
    window_id: u32,
    window: Mutex<DesktopFocusWindow>,
    spaces: Vec<(u32, i64)>,
    hardware_generation: u32,
}

fn desktop_current_spaces() -> Option<Vec<(u32, i64)>> {
    let displays = CGDisplay::active_displays()
        .ok()?
        .into_iter()
        .filter(|id| {
            let display = CGDisplay::new(*id);
            !(display.vendor_number() == 0x1D5E && display.model_number() == 0xA6D5)
        })
        .collect::<Vec<_>>();
    let spaces = desktop_spaces(&displays);
    if spaces["available"] != true {
        return None;
    }
    let mut current = Vec::new();
    for row in spaces["displays"].as_array()? {
        let Some(space) = row["currentSpaceId"].as_i64() else {
            continue;
        };
        for display in row["displayIds"].as_array()? {
            if let Some(id) = display.as_u64().and_then(|id| u32::try_from(id).ok()) {
                current.push((id, space));
            }
        }
    }
    current.sort_unstable();
    current.dedup();
    (!current.is_empty()).then_some(current)
}
pub(crate) fn desktop_focus_baseline() -> Option<DesktopSpaceBaseline> {
    if !accessibility_granted() {
        return None;
    }
    let hardware_generation = desktop_hardware_generation();
    let app = foreground_application(super::app_activation::frontmost_pid()?)?;
    let identity = desktop_process_identity(&app).ok()?;
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(150));
    let root = AXUIElement::application(app.pid);
    let window = desktop_ax(&root, "AXFocusedWindow", &mut budget)
        .ok()??
        .downcast::<AXUIElement>()?;
    let window_id = topology_window_id(&window)?;
    let spaces = desktop_current_spaces()?;
    if desktop_hardware_generation() != hardware_generation
        || super::app_activation::frontmost_pid() != Some(app.pid)
        || !budget.structurally_complete()
    {
        return None;
    }
    Some(DesktopSpaceBaseline {
        identity,
        window_id,
        window: Mutex::new(DesktopFocusWindow(window)),
        spaces,
        hardware_generation,
    })
}
pub(crate) fn capture_guard_space() -> Option<super::focus::SpaceCheckpoint> {
    desktop_focus_baseline()
        .map(|baseline| std::sync::Arc::new(baseline) as super::focus::SpaceCheckpoint)
}

impl super::focus::CapturedSpace for DesktopSpaceBaseline {
    fn owner_pid(&self) -> i32 {
        self.identity.app.pid
    }

    fn changed(&self) -> bool {
        desktop_current_spaces().is_some_and(|spaces| spaces != self.spaces)
    }

    fn restore(&self) -> bool {
        self.original_restore().run().0
    }
}

/// Only the original capture or a successful owned-input check can create a
/// restore with a given generation. Both borrow the same window and lock.
pub(crate) struct DesktopSpaceRestore<'a> {
    baseline: &'a DesktopSpaceBaseline,
    generation: u32,
}

impl DesktopSpaceBaseline {
    pub(crate) fn window_id(&self) -> u32 {
        self.window_id
    }

    pub(crate) fn input_unchanged(&self) -> bool {
        desktop_hardware_generation() == self.hardware_generation
    }

    pub(crate) fn original_restore(&self) -> DesktopSpaceRestore<'_> {
        DesktopSpaceRestore {
            baseline: self,
            generation: self.hardware_generation,
        }
    }

    /// Sample before verifying ownership, then require the hardware generation to remain stable.
    pub(crate) fn after_owned_input(
        &self,
        verify: impl FnOnce() -> bool,
    ) -> Option<DesktopSpaceRestore<'_>> {
        let generation = desktop_hardware_generation();
        if !verify() || desktop_hardware_generation() != generation {
            return None;
        }
        Some(DesktopSpaceRestore {
            baseline: self,
            generation,
        })
    }
}

fn desktop_baseline_window_focused(
    baseline: &DesktopSpaceBaseline,
    expected: &AXUIElement,
) -> bool {
    let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(150));
    let root = AXUIElement::application(baseline.identity.app.pid);
    let focused = desktop_ax(&root, "AXFocusedWindow", &mut budget)
        .ok()
        .flatten()
        .and_then(|value| value.downcast::<AXUIElement>());
    focused.is_some_and(|focused| unsafe {
        CFEqual(focused.as_CFTypeRef(), expected.as_CFTypeRef()) != 0
    }) && budget.structurally_complete()
}
impl DesktopSpaceRestore<'_> {
    // Diagnostics report which existing test stopped the restore. They perform no extra native reads.
    pub(crate) fn run(self) -> (bool, &'static str) {
        let baseline = self.baseline;
        if desktop_hardware_generation() != self.generation {
            return (false, "hardware_generation_changed");
        }
        if super::app_activation::frontmost_pid() != Some(baseline.identity.app.pid) {
            return (false, "previous_app_not_frontmost");
        }
        if desktop_same_process(&baseline.identity).is_err() {
            return (false, "previous_process_changed");
        }
        let Some(current) = desktop_current_spaces() else {
            return (false, "space_read_unavailable");
        };
        if current.iter().map(|(id, _)| *id).collect::<Vec<_>>()
            != baseline.spaces.iter().map(|(id, _)| *id).collect::<Vec<_>>()
        {
            return (false, "display_set_changed");
        }
        let window_owner = baseline
            .window
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let window = &window_owner.0;
        if topology_window_id(window) != Some(baseline.window_id) {
            return (false, "window_id_changed");
        }
        if desk_window_owner(baseline.window_id).ok().flatten() != Some(baseline.identity.app.pid) {
            return (false, "window_owner_unconfirmed");
        }
        if current == baseline.spaces && desktop_baseline_window_focused(baseline, window) {
            return (true, "already_exact");
        }
        let mut budget = NativeAxReadBudget::successor(Instant::now() + Duration::from_millis(150));
        let actions = command_menu_read(&mut budget, window, || window.action_names())
            .ok()
            .flatten();
        if !actions.is_some_and(|actions| actions.iter().any(|action| action.to_string() == "AXRaise")) {
            return (false, "raise_unavailable");
        }
        if desktop_hardware_generation() != self.generation {
            return (false, "hardware_changed_before_raise");
        }
        if window.perform_action(&CFString::from_static_string("AXRaise")).is_err() {
            return (false, "raise_failed");
        }
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline {
            if desktop_hardware_generation() != self.generation {
                return (false, "hardware_changed_during_restore");
            }
            if super::app_activation::frontmost_pid() != Some(baseline.identity.app.pid) {
                return (false, "frontmost_changed_during_restore");
            }
            if desktop_current_spaces().is_some_and(|spaces| spaces == baseline.spaces)
                && desktop_baseline_window_focused(baseline, window)
            {
                return (true, "raised_exact");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        (false, "exact_window_not_restored")
    }
}
