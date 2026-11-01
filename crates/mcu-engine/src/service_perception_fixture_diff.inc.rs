// Bounded mismatch evidence for the owned VM E2E fixtures only. Never serialize app text,
// AX values, secure rows, hashes, identifiers supplied by the app, or captured pixels.
#[cfg(target_os = "macos")]
fn perception_fixture_unshared_metadata(
    before: &Observation,
    after: &Observation,
) -> Option<String> {
    if before.app.pid != after.app.pid || before.app.bundle_id != after.app.bundle_id {
        return None;
    }
    let bundle = before.app.bundle_id.as_deref()?;
    if !matches!(
        bundle,
        "dev.novnski.macos-computer-use.fixture.native-actions"
            | "dev.novnski.macos-computer-use.fixture.native-actions.gtk-stand-in"
            | "dev.novnski.macos-computer-use.fixture.native-actions.gtk-two-stand-in"
            | "dev.novnski.macos-computer-use.fixture.fingerprint"
    ) || private_engine_configuration().ok().flatten().is_none()
    {
        return None;
    }
    use std::collections::{HashMap, HashSet};
    fn safe_id(id: &str) -> Option<u64> {
        id.strip_prefix('r')?.parse().ok()
    }
    fn role(role: Option<&str>) -> &'static str {
        match role {
            Some("AXWindow") => "window",
            Some("AXGroup") => "group",
            Some("AXButton") => "button",
            Some("AXScrollArea") => "scroll_area",
            Some("AXScrollBar") => "scroll_bar",
            Some("AXTextArea") => "text_area",
            Some("AXTextField") => "text_field",
            Some("AXStaticText") => "static_text",
            Some("AXLayoutArea") => "layout_area",
            None => "missing",
            _ => "other",
        }
    }
    fn subrole(value: Option<&str>) -> &'static str {
        match value {
            None => "none",
            Some("AXStandardWindow") => "standard_window",
            Some("AXCloseButton") => "close_button",
            Some("AXZoomButton") => "zoom_button",
            Some("AXMinimizeButton") => "minimize_button",
            _ => "other",
        }
    }
    fn rows(
        source: &[ObservedElement],
        other: &[ObservedElement],
    ) -> (Vec<serde_json::Value>, usize, usize) {
        let other_ids = other
            .iter()
            .map(|row| row.id.as_str())
            .collect::<HashSet<_>>();
        let by_id = source
            .iter()
            .map(|row| (row.id.as_str(), row))
            .collect::<HashMap<_, _>>();
        let unmatched = source
            .iter()
            .enumerate()
            .filter(|(_, row)| !other_ids.contains(row.id.as_str()));
        let mut shown = Vec::new();
        let mut total = 0usize;
        let mut secure_omitted = 0usize;
        for (index, row) in unmatched {
            total += 1;
            if row.secure {
                secure_omitted += 1;
                continue;
            }
            if shown.len() >= 8 {
                continue;
            }
            let parent = row.parent_id.as_deref();
            let frame = row.frame.and_then(|value| {
                let coords = [value.x, value.y, value.width, value.height];
                coords
                    .iter()
                    .all(|number| number.is_finite())
                    .then_some(coords)
            });
            shown.push(serde_json::json!({
                "index": index,
                "id": safe_id(&row.id),
                "parentId": parent.and_then(safe_id),
                "parentRole": role(parent.and_then(|id| by_id.get(id)).and_then(|value| value.role.as_deref())),
                "role": role(row.role.as_deref()),
                "subrole": subrole(row.subrole.as_deref()),
                "depth": row.depth,
                "childCount": row.child_count,
                "frame": frame,
                "actionCount": row.actions.len(),
                "enabled": row.enabled,
                "focused": row.focused,
            }));
        }
        (shown, total, secure_omitted)
    }
    let (lost, lost_total, lost_secure_omitted) = rows(&before.elements, &after.elements);
    let (gained, gained_total, gained_secure_omitted) = rows(&after.elements, &before.elements);
    serde_json::to_string(&serde_json::json!({
        "lost": lost, "lostTotal": lost_total, "lostSecureOmitted": lost_secure_omitted,
        "gained": gained, "gainedTotal": gained_total, "gainedSecureOmitted": gained_secure_omitted,
        "rowLimit": 8,
    }))
    .ok()
}
