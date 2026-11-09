include!("service_perception_prefix.inc.rs");

// Classification of one paired-read attempt (docs/features/rust-paired-coherence.md).

/// What an attempt's two reads and the AX monitor say about the image between them.
#[cfg(target_os = "macos")]
enum PairVerdict {
    /// No notification and identical reads.
    Strict,
    /// Only values of volatile-role elements moved; the IDs whose value differs.
    Layout(Vec<String>),
    /// Anything else; `opening` when a window or sheet is still appearing or filling in.
    Differs { opening: bool },
}

#[cfg(target_os = "macos")]
fn perception_volatile_role(row: &ObservedElement) -> bool {
    row.role
        .as_deref()
        .is_some_and(|role| native::PAIR_VOLATILE_ROLES.contains(&role))
}

/// The compared state: app identity, windows, every element and its full value fingerprint. With
/// `layout`, the values of volatile-role elements are left out. Secure values are never present.
#[cfg(target_os = "macos")]
fn perception_state_bytes(observation: &Observation, layout: bool) -> Vec<u8> {
    let elements = observation
        .elements
        .iter()
        .map(|row| {
            let mut value = serde_json::to_value(row).unwrap_or(serde_json::Value::Null);
            let volatile = layout && perception_volatile_role(row);
            if volatile && let Some(fields) = value.as_object_mut() {
                fields.remove("value");
                fields.remove("text");
            }
            serde_json::json!([value, if volatile { None } else { row.value_fingerprint }])
        })
        .collect::<Vec<_>>();
    serde_json::to_vec(&serde_json::json!({
        "app": {"pid": observation.app.pid, "bundleId": observation.app.bundle_id},
        "windows": observation.windows,
        "elements": elements,
    }))
    .unwrap_or_default()
}

/// SHA-256 of the returned after-state, lowercase hex.
#[cfg(target_os = "macos")]
fn perception_state_hash(observation: &Observation) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(perception_state_bytes(observation, false))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A copy whose volatile-role elements carry no value, for the layout-only validation.
#[cfg(target_os = "macos")]
fn perception_layout_copy(observation: &Observation) -> Observation {
    let mut copy = observation.clone();
    for row in copy
        .elements
        .iter_mut()
        .filter(|row| perception_volatile_role(row))
    {
        row.value = None;
        row.text = None;
        row.value_fingerprint = None;
    }
    copy
}

/// A sheet's own elements differ between the reads (a sheet or open panel still filling in). A
/// change elsewhere does not count.
#[cfg(target_os = "macos")]
fn perception_sheet_changing(before: &Observation, after: &Observation) -> bool {
    let has_sheet = |state: &Observation| {
        state
            .elements
            .iter()
            .any(|row| row.role.as_deref() == Some("AXSheet"))
    };
    if !has_sheet(before) && !has_sheet(after) {
        return false;
    }
    fn table(state: &Observation) -> HashMap<&str, &ObservedElement> {
        state
            .elements
            .iter()
            .map(|row| (row.id.as_str(), row))
            .collect()
    }
    let (earlier, later) = (table(before), table(after));
    let under_sheet = |id: &str, rows: &HashMap<&str, &ObservedElement>| {
        let mut current = Some(id.to_owned());
        for _ in 0..40 {
            let Some(row) = current.as_deref().and_then(|key| rows.get(key)) else {
                return false;
            };
            if row.role.as_deref() == Some("AXSheet") {
                return true;
            }
            current = row.parent_id.clone();
        }
        false
    };
    let row_bytes = |row: Option<&&ObservedElement>| {
        row.map(|row| (serde_json::to_vec(row).unwrap_or_default(), row.value_fingerprint))
    };
    earlier
        .keys()
        .chain(later.keys())
        .filter(|id| row_bytes(earlier.get(*id)) != row_bytes(later.get(*id)))
        .any(|id| under_sheet(id, &later) || under_sheet(id, &earlier))
}

#[cfg(target_os = "macos")]
fn perception_pair_verdict(
    before: &Observation,
    after: &Observation,
    monitor: &native::PairMonitor,
) -> PairVerdict {
    if monitor.generation() == 0
        && perception_state_bytes(before, false) == perception_state_bytes(after, false)
    {
        return PairVerdict::Strict;
    }
    if monitor.only_volatile_values()
        && perception_state_bytes(before, true) == perception_state_bytes(after, true)
    {
        let earlier = before
            .elements
            .iter()
            .map(|row| (row.id.as_str(), (&row.value, row.value_fingerprint)))
            .collect::<HashMap<_, _>>();
        return PairVerdict::Layout(
            after
                .elements
                .iter()
                .filter(|row| {
                    earlier.get(row.id.as_str()) != Some(&(&row.value, row.value_fingerprint))
                })
                .map(|row| row.id.clone())
                .collect(),
        );
    }
    let ids = |state: &Observation| {
        state
            .windows
            .iter()
            .map(|window| window.window_id)
            .collect::<std::collections::BTreeSet<_>>()
    };
    PairVerdict::Differs {
        opening: monitor.windows_changing()
            || ids(before) != ids(after)
            || perception_sheet_changing(before, after),
    }
}
