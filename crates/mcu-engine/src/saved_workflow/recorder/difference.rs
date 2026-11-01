use super::*;
use std::collections::HashMap;
// Both snapshots belong to this recording session and must still describe the same app and
// one unchanged AX window. Stable element IDs are process-local CFEqual registry keys; they
// are used only to compare these snapshots and are never written to a workflow.
pub(super) fn same_recorded_app(app: &RunningApplication, after_app: &RunningApplication) -> bool {
    app.pid > 0
        && app.pid == after_app.pid
        && app.bundle_id == after_app.bundle_id
        && app.name == after_app.name
}
pub(super) fn same_observation_scope(
    before_app: Option<&RunningApplication>,
    after_app: &RunningApplication,
    before: &[ObservedElement],
    after: &[ObservedElement],
) -> bool {
    let Some(app) = before_app else {
        return false;
    };
    if !same_recorded_app(app, after_app) {
        return false;
    }
    before.iter().any(|row| {
        row.role.as_deref() == Some("AXWindow")
            && row.parent_id.is_none()
            && !row.id.is_empty()
            && before.iter().filter(|item| item.id == row.id).count() == 1
            && after.iter().filter(|item| item.id == row.id).count() == 1
            && after.iter().any(|item| {
                item.id == row.id
                    && item.role.as_deref() == Some("AXWindow")
                    && item.parent_id.is_none()
            })
    })
}
fn index_rows(rows: &[ObservedElement]) -> HashMap<&str, Option<&ObservedElement>> {
    let mut index: HashMap<&str, Option<&ObservedElement>> = HashMap::with_capacity(rows.len());
    for row in rows.iter().filter(|row| !row.id.is_empty()) {
        index
            .entry(row.id.as_str())
            .and_modify(|value| *value = None)
            .or_insert(Some(row));
    }
    index
}
fn root_window_id<'a>(
    index: &HashMap<&'a str, Option<&'a ObservedElement>>,
    mut row: &'a ObservedElement,
) -> Option<&'a str> {
    for _ in 0..=32 {
        if row.role.as_deref() == Some("AXWindow") && row.parent_id.is_none() {
            return (!row.id.is_empty()).then_some(row.id.as_str());
        }
        let id = row.parent_id.as_deref()?;
        row = index.get(id).copied().flatten()?;
    }
    None
}
pub(super) fn conditions(
    before: &[ObservedElement],
    after: &[ObservedElement],
    step: &Value,
) -> Value {
    let mut output = Vec::new();
    let mut acted = Value::Null;
    let before_index = index_rows(before);
    let after_index = index_rows(after);
    for row in after.iter().filter(|r| !r.secure) {
        let Some(window_id) = root_window_id(&after_index, row) else {
            continue;
        };
        let Some(before_window) = before_index.get(window_id).copied().flatten() else {
            continue;
        };
        if before_window.role.as_deref() != Some("AXWindow")
            || before_window.parent_id.is_some()
            || after_index.get(window_id).copied().flatten().is_none()
        {
            continue;
        }
        if row.id.is_empty()
            || after_index
                .get(row.id.as_str())
                .copied()
                .flatten()
                .is_none()
        {
            continue;
        }
        let first = before_index.get(row.id.as_str());
        if first.is_some_and(Option::is_none)
            || first
                .copied()
                .flatten()
                .is_some_and(|item| item.role != row.role)
        {
            continue;
        }
        let old = first.copied().flatten().or_else(|| {
            let id = row.identifier.as_deref().filter(|id| !id.is_empty())?;
            let mut previous = before
                .iter()
                .filter(|item| item.identifier.as_deref() == Some(id) && item.role == row.role);
            let item = previous.next()?;
            (previous.next().is_none()
                && after
                    .iter()
                    .filter(|item| item.identifier.as_deref() == Some(id) && item.role == row.role)
                    .count()
                    == 1)
                .then_some(item)
        });
        if old.is_some_and(|item| root_window_id(&before_index, item) != Some(window_id)) {
            continue;
        }
        // A formerly secure field must not become a source of stored values merely because
        // its later accessibility representation is no longer marked secure.
        if old.is_some_and(|item| item.secure) {
            continue;
        }
        if old.is_some_and(|old| old.value == row.value && old.title == row.title) {
            continue;
        }
        if row.value.as_deref().unwrap_or("").is_empty() {
            continue;
        }
        if old.is_some()
            && row.identifier == step["target"]["identifier"].as_str().map(str::to_owned)
            && row.identifier.is_some()
        {
            if old.is_some_and(|previous| previous.value != row.value) {
                acted = json!({"value":row.value});
            }
            continue;
        }
        // Do not create an expectation that was already true or cannot uniquely describe the
        // observed row. In particular, repeated static labels are not identity evidence.
        let matches = |item: &&ObservedElement| {
            item.role == row.role
                && item.value == row.value
                && (row.identifier.is_none() || item.identifier == row.identifier)
        };
        if before.iter().any(|item| matches(&item)) || after.iter().filter(matches).count() != 1 {
            continue;
        }
        if output.len() < 8
            && (row.identifier.is_some() || row.role.as_deref() == Some("AXStaticText"))
        {
            output.push(json!({"kind":"element","state":"appears","match":{"identifier":row.identifier,"role":row.role,"value":row.value,"exact":true}}));
        }
    }
    if output.is_empty() && acted.is_null() {
        Value::Null
    } else {
        json!({"conditions":output,"target":acted})
    }
}
