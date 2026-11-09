// Bounded passive metadata for an exact foreign window, with no input authority.
// No authority is created: return bounded text/button labels for a generic foreign-window row.
fn foreign_distraction_summary(
    window: &ScreenWindow,
    owner: &RunningApplication,
    windows: &[ScreenWindow],
    budget: &mut NativeAxReadBudget,
    remaining_nodes: &mut usize,
    control: &RequestControl,
) -> Option<ForeignSummary> {
    control.check_before_dispatch().ok()?;
    // Resolve/policy-check this exact owner before any AX read, including the application root.
    if owner.pid != window.pid || ensure_target_allowed(owner).is_err()
        || policy_require_app(owner, None).is_err()
    {
        return None;
    }
    let root = AXUIElement::application(owner.pid);
    if !context_owner(&root, owner.pid) { return None; }
    let candidates = budget.read(&root, || root.windows())?;
    if candidates.len() > 32 { return None; }
    let same_frame = |a: ElementFrame, b: ElementFrame| {
        (a.x - b.x).abs() <= 2.0 && (a.y - b.y).abs() <= 2.0
            && (a.width - b.width).abs() <= 2.0 && (a.height - b.height).abs() <= 2.0
    };
    // Frame agreement is a consistency check, not a window identity proof. Reuse the
    // isolated native AX window-number helper already used by observation and topology.
    if windows.iter().filter(|candidate| {
        candidate.id == window.id && candidate.pid == owner.pid
    }).count() != 1 { return None; }
    let mut matched = None;
    for element in candidates.iter() {
        control.check_before_dispatch().ok()?;
        if !context_owner(&element, owner.pid) { return None; }
        let id = budget.read(&element, || {
            Ok::<_, accessibility::Error>(topology_window_id(&element))
        }).flatten();
        if id != Some(window.id) { continue; }
        if matched.is_some() { return None; }
        let frame = frame_budgeted(&element, budget)?;
        if !same_frame(frame, window.bounds) { return None; }
        matched = Some(element.clone());
    }
    let matched = matched?;
    let mut queue = std::collections::VecDeque::from([(matched.clone(), 0usize)]);
    let mut seen = HashSet::new();
    let mut summary = ForeignSummary::default();
    while let Some((element, depth)) = queue.pop_front() {
        control.check_before_dispatch().ok()?;
        if budget.exhausted() || *remaining_nodes == 0 || depth > 14
            || !context_owner(&element, owner.pid)
        { return None; }
        let identity = unsafe { CFHash(element.as_CFTypeRef()) };
        if !seen.insert(identity) { continue; }
        *remaining_nodes -= 1;
        summary.nodes += 1;
        let role = budget.read(&element, || element.role())?.to_string();
        let subrole = match budget.read_result(&element, || element.subrole())? {
            Ok(value) => Some(value.to_string()),
            Err(error) if is_absent_ax_attribute(&error)
                || capture_role_cannot_be_secure(&role) => None,
            Err(_) => return None,
        };
        if subrole.as_deref() == Some(kAXSecureTextFieldSubrole) {
            summary.secure = true;
            continue;
        }
        if matches!(role.as_str(), "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox") {
            continue;
        }
        if matches!(role.as_str(), "AXButton" | "AXPopUpButton" | "AXMenuButton") {
            if summary.buttons.len() < 8
                && let Some(title) = budget.read(&element, || element.title()) {
                summary.buttons.push(title.to_string().chars().take(80).collect());
            }
            continue;
        }
        if role == "AXStaticText" {
            if summary.texts.len() < 8
                && let Some(value) = budget.read(&element, || element.value()).and_then(scalar_value) {
                summary.texts.push(value.trim().chars().take(300).collect());
            }
            continue;
        }
        let children = match budget.read_result(&element, || element.children())? {
            Ok(value) => value,
            Err(error) if is_absent_ax_attribute(&error) => continue,
            Err(_) => return None,
        };
        if usize::try_from(children.len()).ok()? > *remaining_nodes { return None; }
        queue.extend(children.iter().map(|child| (child.clone(), depth + 1)));
    }
    control.check_before_dispatch().ok()?;
    if budget.exhausted() || budget.timed_out() > 0 { return None; }
    let live_owner = NSRunningApplication::runningApplicationWithProcessIdentifier(owner.pid)
        .as_deref().and_then(application)?;
    if live_owner.bundle_id != owner.bundle_id || live_owner.name != owner.name
        || ensure_target_allowed(&live_owner).is_err()
        || policy_require_app(&live_owner, None).is_err()
    { return None; }
    let live = blocker_screen_windows();
    if !live.iter().any(|candidate| candidate.id == window.id
        && candidate.pid == owner.pid && same_frame(candidate.bounds, window.bounds))
    { return None; }
    let live_id = budget.read(&matched, || {
        Ok::<_, accessibility::Error>(topology_window_id(&matched))
    }).flatten();
    control.check_before_dispatch().ok()?;
    if live_id != Some(window.id) || budget.exhausted() || budget.timed_out() > 0 { return None; }
    Some(summary)
}
