// Temporary, fixture-only E2E diagnostics. Never an authority or capture fallback.
std::thread_local! {
    static CASE35_CAPTURE_DIAGNOSTIC: std::cell::RefCell<Option<serde_json::Value>> =
        const { std::cell::RefCell::new(None) };
}

pub(crate) fn case35_capture_diagnostic_clear() {
    CASE35_CAPTURE_DIAGNOSTIC.with(|slot| *slot.borrow_mut() = None);
}

pub(crate) fn case35_capture_diagnostic_take() -> Option<serde_json::Value> {
    CASE35_CAPTURE_DIAGNOSTIC.with(|slot| slot.borrow_mut().take())
}

fn case35_capture_diagnostic_store(value: serde_json::Value) {
    CASE35_CAPTURE_DIAGNOSTIC.with(|slot| *slot.borrow_mut() = Some(value));
}

fn case35_capture_diagnostic_enabled(target: Option<&str>, control: &RequestControl) -> bool {
    if target != Some("dev.novnski.macos-computer-use.fixture.native-actions")
        || control.activity_summary() != Some("case35.capture-diagnostic")
        || std::env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Ok("1")
    {
        return false;
    }
    static IS_VM: OnceLock<bool> = OnceLock::new();
    *IS_VM.get_or_init(|| {
        let mut value: libc::c_int = 0;
        let mut length = std::mem::size_of_val(&value);
        // SAFETY: sysctlbyname is read-only here and both output pointers are valid.
        let result = unsafe {
            libc::sysctlbyname(
                c"kern.hv_vmm_present".as_ptr(),
                (&raw mut value).cast(),
                &raw mut length,
                std::ptr::null_mut(),
                0,
            )
        };
        result == 0 && length == std::mem::size_of_val(&value) && value == 1
    })
}

fn case35_selected_window_diagnostic(
    window: &AXUIElement,
    pid: i32,
    frame: ElementFrame,
    control: &RequestControl,
) -> serde_json::Value {
    if control.check_after_dispatch().is_err()
        || control.remaining().is_some_and(|remaining| remaining < Duration::from_millis(100))
    {
        return serde_json::json!({"metadataUnavailable":"cancelled_or_deadline"});
    }
    let mut owner = 0;
    // SAFETY: window is a live retained AX handle and owner is a writable pid_t.
    let status = unsafe {
        accessibility_sys::AXUIElementGetPid(window.as_concrete_TypeRef(), &raw mut owner)
    };
    if status != 0 || owner != pid {
        return serde_json::json!({"ownerVerified":false});
    }
    let deadline = control.deadline.map_or(Instant::now() + Duration::from_millis(80), |value| {
        value.min(Instant::now() + Duration::from_millis(80))
    });
    let mut budget = NativeAxReadBudget::successor(deadline);
    budget.per_read = Duration::from_millis(30);
    let role = budget.read(window, || window.role()).map(|role| {
        match role.to_string().as_str() {
            "AXWindow" => "AXWindow",
            "AXSheet" => "AXSheet",
            "AXDialog" => "AXDialog",
            _ => "other",
        }
    });
    // Existing dynamically resolved AX-to-window helper; diagnostic only, never authority.
    let window_id = budget.read(window, || Ok::<_, accessibility::Error>(topology_window_id(window))).flatten();
    serde_json::json!({
        "ownerVerified":true,
        "frameAtSelection":frame,
        "roleReadAfterFailure":role,
        "windowIdReadAfterFailure":window_id,
        "windowIdMethod":"_AXUIElementGetWindow",
    })
}

fn case35_cg_candidates_diagnostic(rows: &[(u32, CGRect)]) -> serde_json::Value {
    // macOS 27 lists several hidden 1920x30 rows per app, so eight rows can miss a real window.
    let items = rows.iter().take(24).map(|(id, bounds)| serde_json::json!({
        "windowId":id,
        "frame":{"x":bounds.origin.x,"y":bounds.origin.y,"width":bounds.size.width,"height":bounds.size.height},
    })).collect::<Vec<_>>();
    serde_json::json!({"count":rows.len(),"truncated":rows.len()>items.len(),"items":items})
}

fn case35_ax_window_row(
    window: &AXUIElement,
    pid: i32,
    budget: &mut NativeAxReadBudget,
) -> serde_json::Value {
    if !context_owner(window, pid) {
        return serde_json::json!({"ownerVerified":false});
    }
    let role = budget.read(window, || window.role()).map(|role| {
        match role.to_string().as_str() {
            "AXWindow" => "AXWindow",
            "AXSheet" => "AXSheet",
            "AXDialog" => "AXDialog",
            _ => "other",
        }
    });
    let window_id = budget
        .read(window, || Ok::<_, accessibility::Error>(topology_window_id(window)))
        .flatten();
    let frame = frame_budgeted(window, budget);
    serde_json::json!({"ownerVerified":true,"role":role,"windowId":window_id,"frame":frame})
}

// One passive read after a window_not_found, so a stage with no recorder (the post-capture
// revalidation) still leaves evidence. IDs, frames, fixed role buckets and counts only.
fn case35_post_failure_snapshot(pid: i32, control: &RequestControl) -> serde_json::Value {
    if control.check_after_dispatch().is_err()
        || control.remaining().is_some_and(|remaining| remaining < Duration::from_millis(100))
    {
        return serde_json::json!({"unavailable":"cancelled_or_deadline"});
    }
    let deadline = control.deadline.map_or(Instant::now() + Duration::from_millis(400), |value| {
        value.min(Instant::now() + Duration::from_millis(400))
    });
    let mut budget = NativeAxReadBudget::successor(deadline);
    budget.per_read = Duration::from_millis(60);
    let root = AXUIElement::application(pid);
    let focused = budget.read(&root, || root.focused_window());
    let main = budget.read(&root, || root.main_window());
    let windows = budget.read(&root, || root.windows());
    let focused_row = focused.as_ref().map(|window| case35_ax_window_row(window, pid, &mut budget));
    let main_row = main.as_ref().map(|window| case35_ax_window_row(window, pid, &mut budget));
    let listed = windows.as_ref().zip(focused.as_ref())
        .map(|(windows, focused)| windows.iter().any(|window| *window == *focused));
    let ax_count = windows.as_ref().map(|windows| windows.len());
    let ax_rows = windows.as_ref().map(|windows| {
        windows.iter().take(8)
            .map(|window| case35_ax_window_row(&window, pid, &mut budget))
            .collect::<Vec<_>>()
    });
    let cg = capture_candidates(pid).ok().map(|rows| case35_cg_candidates_diagnostic(&rows));
    let on_screen = hover_windows(pid).map(|rows| rows.into_iter().take(24).map(|row| serde_json::json!({
        "windowId":row.id, "layer":row.layer, "frame":row.bounds,
    })).collect::<Vec<_>>());
    serde_json::json!({
        "source":"post_failure_read_not_the_failed_capture",
        "focusedWindow":focused_row, "mainWindow":main_row,
        "focusedListedInAXWindows":listed,
        "axWindowCount":ax_count, "axWindows":ax_rows,
        "cgLayer0Rows":cg, "onScreenRows":on_screen,
        "budgetExhausted":budget.exhausted(),
    })
}

// Attached only to window_not_found under the VM fixture gate. A missing object now means the
// gate was inactive, because a failure at any stage produces at least the post-failure read.
pub(crate) fn case35_capture_diagnostic_finish(
    stage: Option<serde_json::Value>,
    pid: i32,
    bundle_id: Option<&str>,
    control: &RequestControl,
) -> Option<serde_json::Value> {
    if !case35_capture_diagnostic_enabled(bundle_id, control) {
        return stage;
    }
    let mut detail = stage.unwrap_or_else(|| serde_json::json!({"stage":"no_stage_recorded"}));
    detail["postFailure"] = case35_post_failure_snapshot(pid, control);
    Some(detail)
}

struct Case35CaptureSelection<'a> {
    enabled: bool,
    pid: i32,
    requested: Option<u32>,
    window: &'a AXUIElement,
    frame: ElementFrame,
    control: &'a RequestControl,
}
impl Case35CaptureSelection<'_> {
    fn record(&self, mut value: serde_json::Value) {
        if !self.enabled {
            return;
        }
        let Some(object) = value.as_object_mut() else { return; };
        object.insert("ownerPid".into(), serde_json::json!(self.pid));
        object.insert("requestedWindowId".into(), serde_json::json!(self.requested));
        object.insert("selectedAX".into(), case35_selected_window_diagnostic(
            self.window, self.pid, self.frame, self.control,
        ));
        case35_capture_diagnostic_store(value);
    }
}
