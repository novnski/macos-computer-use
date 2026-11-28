include!("service_perception_fixture_diff.inc.rs");
include!("service_perception_titlebar_pair.inc.rs");

// A refused pair must not reveal any AX content in its diagnostic. The JSON keys here
// are the fixed, serde-derived observation/window field names; values are never emitted.
#[cfg(target_os = "macos")]
fn perception_changed_fields(
    before: &Result<serde_json::Value, serde_json::Error>,
    after: &Result<serde_json::Value, serde_json::Error>,
) -> String {
    use std::collections::BTreeSet;

    let (Ok(serde_json::Value::Array(before)), Ok(serde_json::Value::Array(after))) =
        (before, after)
    else {
        return "serialization".into();
    };
    let mut fields = BTreeSet::new();
    if before.len() != after.len() {
        fields.insert("count".to_string());
    }
    for (left, right) in before.iter().zip(after) {
        if left == right {
            continue;
        }
        match (left.as_object(), right.as_object()) {
            (Some(left), Some(right)) => {
                for key in left.keys().chain(right.keys()) {
                    if left.get(key) != right.get(key) {
                        fields.insert(key.clone());
                    }
                }
            }
            _ => {
                fields.insert("row".into());
            }
        }
    }
    if fields.is_empty() {
        "none".into()
    } else {
        fields.into_iter().collect::<Vec<_>>().join(",")
    }
}

// IDs and app-provided values never leave the process. Only counts, fixed role buckets and
// serde field names are returned, including differences aligned to the same native identity.
#[cfg(target_os = "macos")]
fn perception_identity_difference(
    before: &[ObservedElement],
    after: &[ObservedElement],
    max_depth: usize,
) -> String {
    use std::collections::{BTreeMap, HashMap};

    fn role_bucket(role: Option<&str>) -> &'static str {
        match role {
            Some("AXWindow") => "window",
            Some("AXGroup") => "group",
            Some("AXScrollArea") => "scroll_area",
            Some("AXScrollBar") => "scroll_bar",
            Some("AXTextArea") => "text_area",
            Some("AXTextField") => "text_field",
            Some("AXStaticText") => "static_text",
            Some("AXButton") => "button",
            _ => "other",
        }
    }

    let before_ids = before
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    let after_ids = after
        .iter()
        .map(|row| (row.id.as_str(), row))
        .collect::<HashMap<_, _>>();
    let mut lost = BTreeMap::new();
    let mut gained = BTreeMap::new();
    for row in before
        .iter()
        .filter(|row| !after_ids.contains_key(row.id.as_str()))
    {
        *lost
            .entry(role_bucket(row.role.as_deref()))
            .or_insert(0_usize) += 1;
    }
    for row in after
        .iter()
        .filter(|row| !before_ids.contains_key(row.id.as_str()))
    {
        *gained
            .entry(role_bucket(row.role.as_deref()))
            .or_insert(0_usize) += 1;
    }
    let shared_before = before
        .iter()
        .filter(|row| after_ids.contains_key(row.id.as_str()))
        .collect::<Vec<_>>();
    let shared_after = shared_before
        .iter()
        .map(|row| after_ids[row.id.as_str()])
        .collect::<Vec<_>>();
    let shared_order_changed = !before
        .iter()
        .filter(|row| after_ids.contains_key(row.id.as_str()))
        .map(|row| &row.id)
        .eq(after
            .iter()
            .filter(|row| before_ids.contains_key(row.id.as_str()))
            .map(|row| &row.id));
    let first_id_difference = before
        .iter()
        .zip(after)
        .position(|(a, b)| a.id != b.id)
        .or_else(|| (before.len() != after.len()).then_some(before.len().min(after.len())));
    let before_wide = before.iter().filter(|row| row.child_count > 150).count();
    let after_wide = after.iter().filter(|row| row.child_count > 150).count();
    let before_eligible_wide = before
        .iter()
        .filter(|row| row.child_count > 150 && row.depth < max_depth)
        .count();
    let after_eligible_wide = after
        .iter()
        .filter(|row| row.child_count > 150 && row.depth < max_depth)
        .count();
    format!(
        "before_count={},after_count={},shared_count={},before_unique={},after_unique={},before_wide={},after_wide={},before_eligible_wide={},after_eligible_wide={},first_id_difference={first_id_difference:?},shared_order_changed={},lost_roles={lost:?},gained_roles={gained:?},shared_fields={}",
        before.len(),
        after.len(),
        shared_before.len(),
        before_ids.len(),
        after_ids.len(),
        before_wide,
        after_wide,
        before_eligible_wide,
        after_eligible_wide,
        shared_order_changed,
        perception_changed_fields(
            &serde_json::to_value(shared_before),
            &serde_json::to_value(shared_after)
        ),
    )
}

#[cfg(target_os = "macos")]
fn perception_validate_pair(
    before: &Observation,
    after: &Observation,
    max_depth: usize,
) -> Result<(), EngineError> {
    let app_changed =
        before.app.pid != after.app.pid || before.app.bundle_id != after.app.bundle_id;
    let timed_out = before.truncated_by_time || after.truncated_by_time;
    let truncation_changed = before.truncated != after.truncated;
    let unresponsive = before.app_unresponsive.is_some() || after.app_unresponsive.is_some();
    let before_elements = serde_json::to_value(&before.elements);
    let after_elements = serde_json::to_value(&after.elements);
    let mut titlebar_refusal = None;
    let elements_changed = match (&before_elements, &after_elements) {
        (Ok(before_rows), Ok(after_rows)) => {
            before_rows != after_rows && {
                titlebar_refusal = perception_titlebar_publication(before, after).err();
                titlebar_refusal.is_some()
            }
        }
        _ => true,
    };
    // Public AX values are bounded to 4,000 characters; the retained fingerprint covers the
    // full nonsecure string and is deliberately omitted from serialized observations.
    let mut fingerprints = std::collections::HashMap::new();
    let mut duplicate_ids = false;
    for row in &before.elements {
        if fingerprints
            .insert(row.id.as_str(), row.value_fingerprint)
            .is_some()
        {
            duplicate_ids = true;
        }
    }
    let mut after_ids = std::collections::HashSet::new();
    let mut value_fingerprint_changed = false;
    for row in &after.elements {
        if !after_ids.insert(row.id.as_str()) {
            duplicate_ids = true;
        }
        if fingerprints
            .get(row.id.as_str())
            .is_some_and(|prior| *prior != row.value_fingerprint)
        {
            value_fingerprint_changed = true;
        }
    }
    let windows_changed = before.windows != after.windows;
    if app_changed
        || timed_out
        || truncation_changed
        || unresponsive
        || elements_changed
        || duplicate_ids
        || value_fingerprint_changed
        || windows_changed
    {
        let element_fields = perception_changed_fields(&before_elements, &after_elements);
        let window_fields = perception_changed_fields(
            &serde_json::to_value(&before.windows),
            &serde_json::to_value(&after.windows),
        );
        let identity_difference = perception_identity_difference(
            &before.elements,
            &after.elements,
            max_depth.clamp(1, 32),
        );
        // A fixed code naming which title-bar rule refused. VM only; a real client never sees it.
        let titlebar_difference = titlebar_refusal
            .filter(|_| crate::private_engine::private_vm_diagnostics())
            .map(|code| format!(", titlebar_publication={code}"))
            .unwrap_or_default();
        let fixture_difference = perception_fixture_unshared_metadata(before, after)
            .map(|value| format!(", fixture_unshared={value}"))
            .unwrap_or_default();
        return Err(perception::error(
            "observation_changed",
            &format!(
                "App content or geometry changed while pairing native pixels; observe again \
                 (app_identity={app_changed}, timed_out={timed_out}, truncation_changed={truncation_changed}, \
                 before_truncated={}, after_truncated={}, unresponsive={unresponsive}, duplicate_ids={duplicate_ids}, value_fingerprint_changed={value_fingerprint_changed}, \
                 element_fields={element_fields}, window_fields={window_fields}, identity_difference={identity_difference}{titlebar_difference}{fixture_difference})",
                before.truncated, after.truncated,
            ),
        ));
    }
    Ok(())
}
