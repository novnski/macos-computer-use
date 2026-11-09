// Candidate fallback: full propagation and refusal E2Es gate release acceptance.
#[cfg(target_os = "macos")]
const ELEMENT_ONLY_SUFFIX_FALLBACK_ENABLED: bool = true;

#[cfg(target_os = "macos")]
// Membership-only classification. The caller owns final pair publication.
// Full capture privacy, blocker/input/intervention and request checks remain caller-owned.
fn membership_suffix_candidate(
    before: &Observation,
    after: &Observation,
    captured_frame: ElementFrame,
) -> Option<usize> {
    if !before.truncated || !after.truncated
        || before.truncated_by_time || after.truncated_by_time
        || before.app_unresponsive.is_some() || after.app_unresponsive.is_some()
        || before.app.pid != after.app.pid || before.app.bundle_id != after.app.bundle_id
        || before.windows != after.windows
        || !before.native_blockers.is_empty() || !after.native_blockers.is_empty()
        || !before.distractions.is_empty() || !after.distractions.is_empty()
        || before.intervention.requires_requery || after.intervention.requires_requery
    { return None; }
    let earlier = before.elements.iter().map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    let later = after.elements.iter().map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    if earlier.len() != before.elements.len() || later.len() != after.elements.len() {
        return None;
    }
    // Compare every shared row, even if it lies beyond the eventual prefix. PartialEq includes
    // private native identity and full value fingerprint, which serialized JSON omits.
    for row in &before.elements {
        if let Some(other) = later.get(row.id.as_str())
            && row != *other
        {
            return None;
        }
    }
    let shared_before = before.elements.iter().filter(|row| later.contains_key(row.id.as_str()))
        .map(|row| row.id.as_str());
    let shared_after = after.elements.iter().filter(|row| earlier.contains_key(row.id.as_str()))
        .map(|row| row.id.as_str());
    if !shared_before.eq(shared_after) { return None; }
    let prefix = before.elements.iter().zip(&after.elements)
        .take_while(|(left, right)| left == right).count();
    if prefix == 0 || prefix == before.elements.len() || prefix == after.elements.len() {
        return None;
    }
    let mut retained_ids = HashSet::new();
    let mut contains_capture_window = false;
    for row in before.elements.iter().take(prefix) {
        if row.parent_id.as_ref().is_some_and(|parent| !retained_ids.contains(parent)) {
            return None;
        }
        retained_ids.insert(row.id.clone());
        contains_capture_window |= row.role.as_deref() == Some("AXWindow")
            && row.frame == Some(captured_frame);
    }
    if !contains_capture_window { return None; }
    // Require actual membership-only churn. A shared-row mutation or reorder already refused.
    let lost = before.elements.iter().enumerate()
        .filter(|(_, row)| !later.contains_key(row.id.as_str())).map(|(index, _)| index)
        .collect::<Vec<_>>();
    let gained = after.elements.iter().enumerate()
        .filter(|(_, row)| !earlier.contains_key(row.id.as_str())).map(|(index, _)| index)
        .collect::<Vec<_>>();
    if lost.is_empty() && gained.is_empty() { return None; }
    if lost.iter().chain(&gained).any(|index| *index < prefix) { return None; }
    Some(prefix)
}
