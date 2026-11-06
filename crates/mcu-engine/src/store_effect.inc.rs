use std::collections::HashSet;

fn classify_effect(
    before: &[ObservedElement],
    after: &[ObservedElement],
    settle_ms: u64,
    settled: bool,
) -> ActionEffect {
    let titlebar_churn = effect_is_titlebar_churn(before, after);
    let before = before
        .iter()
        .map(|element| (element.id.as_str(), element))
        .collect::<HashMap<_, _>>();
    let after = after
        .iter()
        .map(|element| (element.id.as_str(), element))
        .collect::<HashMap<_, _>>();
    let changed = before
        .iter()
        .filter(|(id, element)| after.get(*id).is_none_or(|other| *other != **element))
        .count()
        + after.keys().filter(|id| !before.contains_key(*id)).count();
    ActionEffect {
        kind: if changed == 0 {
            ActionEffectKind::Unchanged
        } else {
            ActionEffectKind::Changed
        },
        changed_elements: changed,
        settle_ms,
        settled,
        titlebar_churn: changed > 0 && titlebar_churn,
    }
}

fn rows_outside_titlebar(elements: &[ObservedElement]) -> HashMap<&str, &ObservedElement> {
    let excluded = titlebar_subtree_ids(elements);
    elements
        .iter()
        .filter(|element| !excluded.contains(element.id.as_str()))
        .map(|element| (element.id.as_str(), element))
        .collect()
}

/// Every difference is inside the title-bar subtree. macOS 27 publishes the full-screen button's
/// child groups on its own schedule, so the same tree read twice can differ there.
fn effect_is_titlebar_churn(before: &[ObservedElement], after: &[ObservedElement]) -> bool {
    let before = rows_outside_titlebar(before);
    let after = rows_outside_titlebar(after);
    before.len() == after.len()
        && before.iter().all(|(id, row)| {
            after.get(id).is_some_and(|other| {
                settle_element_equal(row, other)
                    && row.depth == other.depth
                    && row.focused == other.focused
                    && row.identity_hash == other.identity_hash
                    && row.value_fingerprint == other.value_fingerprint
                    // A window's count moves with its title-bar controls; any other new child
                    // is a new row here.
                    && (row.child_count == other.child_count
                        || row.role.as_deref() == Some("AXWindow"))
            })
        })
}

fn successor_settle_changed(before: &[ObservedElement], after: &[ObservedElement]) -> bool {
    // Determine the title-bar subtree separately in each snapshot. A stable element reparented
    // into content must not inherit its old title-bar exclusion.
    let before_excluded = titlebar_subtree_ids(before);
    let after_excluded = titlebar_subtree_ids(after);
    let before = before
        .iter()
        .filter(|element| !before_excluded.contains(element.id.as_str()))
        .map(|element| (element.id.as_str(), element))
        .collect::<HashMap<_, _>>();
    let after = after
        .iter()
        .filter(|element| !after_excluded.contains(element.id.as_str()))
        .map(|element| (element.id.as_str(), element))
        .collect::<HashMap<_, _>>();
    before.keys().any(|id| !after.contains_key(id))
        || before.iter().any(|(id, element)| {
            after
                .get(*id)
                .is_none_or(|other| !settle_element_equal(element, other))
        })
        || after.iter().any(|(id, element)| {
            !before.contains_key(id)
                && (before_excluded.contains(*id) || !element.actions.is_empty())
        })
}

fn titlebar_subtree_ids(elements: &[ObservedElement]) -> HashSet<&str> {
    // AppKit can publish and revise title-bar controls after an unrelated action. The full effect
    // diff is unchanged; only the settlement predicate excludes these roots and descendants.
    let mut excluded = HashSet::new();
    let mut pending = Vec::new();
    let mut descendants: HashMap<&str, Vec<&str>> = HashMap::new();
    for element in elements {
        let id = element.id.as_str();
        if element.subrole.as_deref().is_some_and(|subrole| {
            matches!(
                subrole,
                "AXCloseButton" | "AXMinimizeButton" | "AXZoomButton" | "AXFullScreenButton"
            )
        }) && excluded.insert(id) {
            pending.push(id);
        }
        if let Some(parent) = element.parent_id.as_deref() {
            descendants.entry(parent).or_default().push(id);
        }
    }
    while let Some(parent) = pending.pop() {
        if let Some(children) = descendants.get(parent) {
            for &child in children {
                if excluded.insert(child) {
                    pending.push(child);
                }
            }
        }
    }
    excluded
}

fn settle_element_equal(left: &ObservedElement, right: &ObservedElement) -> bool {
    // Child counts can change when macOS publishes a title-bar control. Actionable new
    // children are checked explicitly above; the count alone cannot establish settlement.
    left.parent_id == right.parent_id
        && left.role == right.role
        && left.subrole == right.subrole
        && left.title == right.title
        && left.text == right.text
        && left.value == right.value
        && left.secure == right.secure
        && left.modal == right.modal
        && left.settable == right.settable
        && left.actions == right.actions
        && left.selected_text_range == right.selected_text_range
        && left.description == right.description
        && left.identifier == right.identifier
        && left.enabled == right.enabled
        && left.frame == right.frame
}
