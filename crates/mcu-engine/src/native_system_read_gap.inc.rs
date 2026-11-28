// Why a window read stayed incomplete, for a read that issues no authority. Private VM only, and
// only codes and counts: read numbers follow the order of structural reads in
// system_windows_inner (list count, list values, then role, title, subrole, actions per window).
static WINDOW_READ_GAP: Mutex<Option<(i32, serde_json::Value)>> = Mutex::new(None);

fn note_window_read_gap(pid: i32, reason: &str, budget: &NativeAxReadBudget, windows: usize) {
    if !crate::private_engine::private_vm_diagnostics() {
        return;
    }
    let (read, code) = budget.first_structural_failure.unwrap_or((0, 0));
    *WINDOW_READ_GAP
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((
        pid,
        serde_json::json!({
            "reason": reason,
            "firstStructuralRead": read,
            "firstStructuralCode": code,
            "structuralReads": budget.structural_reads,
            "timeouts": budget.timed_out(),
            "windows": windows,
        }),
    ));
}

pub(super) fn take_window_read_gap(pid: i32) -> Option<serde_json::Value> {
    let mut slot = WINDOW_READ_GAP
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if slot.as_ref().is_some_and(|(owner, _)| *owner == pid) {
        return slot.take().map(|(_, gap)| gap);
    }
    None
}
