// macOS 27 publishes the child AXGroups of a window's title-bar buttons on its own schedule, so
// a first paired read can gain one while the app stands still. This is the one tree difference a
// pair tolerates; anything else refuses. The pair presents `after`, which holds every `before` ID.
// A tolerated row is blank and lies inside a button that did not move, so the image still matches.
// Contract: docs/features/rust-perception.md. Refusal codes are fixed strings, never app content.

#[cfg(target_os = "macos")]
fn perception_row_is_blank_group(row: &ObservedElement) -> bool {
    let blank = |value: &Option<String>| value.as_deref().is_none_or(str::is_empty);
    row.role.as_deref() == Some("AXGroup")
        && blank(&row.subrole)
        && blank(&row.title)
        && blank(&row.text)
        && blank(&row.value)
        && blank(&row.description)
        && blank(&row.identifier)
        && row.actions.is_empty()
        && !row.secure
        && row.modal != Some(true)
        && row.settable != Some(true)
        && row.selected_text_range.is_none()
        && row.focused != Some(true)
        // AppKit publishes a chain of single groups. A wider group is not this publication.
        && row.child_count <= 1
}

#[cfg(target_os = "macos")]
fn perception_frame_inside(inner: Option<ElementFrame>, outer: Option<ElementFrame>) -> bool {
    let (Some(inner), Some(outer)) = (inner, outer) else {
        return false;
    };
    inner.x >= outer.x
        && inner.y >= outer.y
        && inner.x + inner.width <= outer.x + outer.width
        && inner.y + inner.height <= outer.y + outer.height
}

#[cfg(target_os = "macos")]
fn perception_row_parent<'a>(
    row: &ObservedElement,
    rows: &std::collections::HashMap<&'a str, &'a ObservedElement>,
) -> Option<&'a ObservedElement> {
    rows.get(row.parent_id.as_deref()?).copied()
}

/// Ok only when `after` is exactly `before` plus macOS 27's own title-bar publication. Rows are
/// compared in full, including the fields that are never serialized, except one child count.
#[cfg(target_os = "macos")]
fn perception_titlebar_publication(
    before: &Observation,
    after: &Observation,
) -> Result<(), &'static str> {
    use std::collections::{HashMap, HashSet};

    if after.elements.len() <= before.elements.len() {
        return Err("no_gained_row");
    }
    // One ordered pass. A removed or reordered row leaves `before` unconsumed.
    let mut prior_rows = before.elements.iter().peekable();
    let mut shared = Vec::with_capacity(before.elements.len());
    let mut gained = Vec::new();
    for row in &after.elements {
        match prior_rows.peek() {
            Some(prior) if prior.id == row.id => {
                shared.push((*prior, row));
                prior_rows.next();
            }
            _ => gained.push(row),
        }
    }
    if prior_rows.next().is_some() {
        return Err("removed_or_reordered");
    }

    let rows = after
        .elements
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    let shared_ids = shared
        .iter()
        .map(|(_, row)| row.id.as_str())
        .collect::<HashSet<_>>();
    let before_titlebar = titlebar_subtree_ids(&before.elements);
    let after_titlebar = titlebar_subtree_ids(&after.elements);
    let mut gained_children = HashMap::<&str, usize>::new();
    let mut gained_windows = HashSet::new();
    for row in &gained {
        if !perception_row_is_blank_group(row) {
            return Err("gained_not_blank");
        }
        if !after_titlebar.contains(row.id.as_str()) {
            return Err("gained_outside_titlebar");
        }
        // Walk at most the deepest possible tree, so a malformed parent cycle still ends.
        let ancestors = || {
            std::iter::successors(perception_row_parent(row, &rows), |ancestor| {
                perception_row_parent(ancestor, &rows)
            })
            .take(33)
        };
        // The nearest row both trees hold owns this one. It must already be in the title bar, and
        // its frame is unchanged because every shared row is compared in full below.
        let owner = ancestors()
            .find(|ancestor| shared_ids.contains(ancestor.id.as_str()))
            .filter(|owner| before_titlebar.contains(owner.id.as_str()))
            .ok_or("gained_outside_titlebar")?;
        if !perception_frame_inside(row.frame, owner.frame) {
            return Err("gained_outside_button");
        }
        let window = ancestors()
            .find(|ancestor| ancestor.role.as_deref() == Some("AXWindow"))
            .ok_or("gained_outside_window")?;
        gained_windows.insert(window.id.as_str());
        if let Some(parent) = row.parent_id.as_deref() {
            *gained_children.entry(parent).or_default() += 1;
        }
    }

    let complete = !before.truncated && !after.truncated;
    for (prior, row) in &shared {
        if prior.child_count == row.child_count {
            if prior != row {
                return Err("shared_row_changed");
            }
            continue;
        }
        let mut aligned = (*prior).clone();
        aligned.child_count = row.child_count;
        if aligned != **row {
            return Err("shared_row_changed");
        }
        let id = row.id.as_str();
        let Some(growth) = row.child_count.checked_sub(prior.child_count) else {
            return Err("child_count_fell");
        };
        let implied = if before_titlebar.contains(id) && after_titlebar.contains(id) {
            growth <= gained_children.get(id).copied().unwrap_or(0)
        } else {
            // An unpublished window child has no row to compare, so this count stays bounded and
            // is accepted only on the owning window of a complete tree.
            row.role.as_deref() == Some("AXWindow")
                && complete
                && gained_windows.contains(id)
                && growth <= gained.len()
        };
        if !implied {
            return Err("child_count_not_implied");
        }
    }
    Ok(())
}
