fn classify_effect(
    before: &[ObservedElement],
    after: &[ObservedElement],
    settle_ms: u64,
    settled: bool,
) -> ActionEffect {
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
    }
}

fn successor_settle_changed(before: &[ObservedElement], after: &[ObservedElement]) -> bool {
    let before = before
        .iter()
        .map(|element| (element.id.as_str(), element))
        .collect::<HashMap<_, _>>();
    let after = after
        .iter()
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
                && !element.actions.is_empty()
                && !element.subrole.as_deref().is_some_and(|subrole| {
                    matches!(
                        subrole,
                        "AXCloseButton" | "AXMinimizeButton" | "AXZoomButton" | "AXFullScreenButton"
                    )
                })
        })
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
