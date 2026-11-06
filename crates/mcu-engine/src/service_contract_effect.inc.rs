include!("service_qt_route_hint.inc.rs");
// Effect summaries use only already-read, stable-ID rows; they never initiate an AX read.
const CONTRACT_VALUE_LIMIT: usize = 8;

fn effect_preview(text: &str, limit: usize) -> String {
    let mut result = String::new();
    let mut units = 0;
    for ch in text.chars() {
        let ch = if ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}') { ' ' } else { ch };
        let count = ch.len_utf16();
        if units + count > limit { break; }
        result.push(ch);
        units += count;
    }
    result
}

fn effect_value_differences(
    before: &[ObservedElement],
    after: &[ObservedElement],
) -> Vec<serde_json::Value> {
    use std::collections::HashMap;
    let mut prior: HashMap<&str, Option<&ObservedElement>> = HashMap::new();
    let mut current: HashMap<&str, usize> = HashMap::new();
    for row in before {
        prior.entry(&row.id).and_modify(|value| *value = None).or_insert(Some(row));
    }
    for row in after { *current.entry(&row.id).or_default() += 1; }
    let mut differences = Vec::new();
    for row in after {
        let Some(Some(old)) = prior.get(row.id.as_str()).copied() else { continue; };
        if current.get(row.id.as_str()) != Some(&1)
            || old.secure || row.secure
            || old.subrole.as_deref() == Some("AXSecureTextField")
            || row.subrole.as_deref() == Some("AXSecureTextField")
            || old.role != row.role || old.subrole != row.subrole || old.identifier != row.identifier
            || old.value == row.value
        { continue; }
        differences.push(serde_json::json!({
            "elementId":row.id,
            "role":row.role.as_deref().map(|value|effect_preview(value,40)),
            "from":old.value.as_deref().map(|value|effect_preview(value,120)),
            "to":row.value.as_deref().map(|value|effect_preview(value,120))
        }));
        if differences.len() == CONTRACT_VALUE_LIMIT { break; }
    }
    differences
}

fn effect_summary(values: &[serde_json::Value]) -> Option<String> {
    // Compact replies prefer independently observed display labels/counters, rather than
    // duplicating text entered into an editable field. Full detail is explicitly requested.
    let row = values.iter().find(|row| matches!(row["role"].as_str(),
        Some("AXStaticText" | "AXHeading" | "AXSlider" | "AXProgressIndicator")))?;
    let role = effect_preview(row["role"].as_str().unwrap_or("element"), 24);
    let quote = |value: &serde_json::Value| {
        value.as_str().map(|text|serde_json::to_string(&effect_preview(text,48)).unwrap_or_default())
            .unwrap_or_else(||"null".into())
    };
    Some(effect_preview(&format!("Value of {role} changed: {} → {}.",
        quote(&row["from"]), quote(&row["to"])), 160))
}

fn effect_target_is_opaque(stored: Option<&StoredObservation>, wire: &serde_json::Value) -> bool {
    if matches!(wire["target"]["kind"].as_str(),Some("point" | "capture_point" | "visual")) {
        return true;
    }
    let Some(stored) = stored else { return true; };
    let id = wire["target"]["elementId"].as_str().or_else(||wire["elementId"].as_str());
    let focused = wire["target"]["kind"] == "focused"
        || matches!(wire["method"].as_str(),Some("press_key" | "type_text"));
    let mut matches = stored.elements.iter().filter(|row|
        id.is_some_and(|id|row.id == id) || (id.is_none() && focused && row.focused == Some(true)));
    let Some(row) = matches.next() else { return true; };
    if matches.next().is_some() { return true; }
    row.secure || row.subrole.as_deref() == Some("AXSecureTextField") ||
        matches!(row.role.as_deref(),None | Some("" | "AXWindow" | "AXSheet" | "AXGroup" |
            "AXSplitGroup" | "AXScrollArea" | "AXLayoutArea" | "AXUnknown" | "AXImage" | "AXApplication"))
}

fn contract_compact_effect(
    stored: Option<&StoredObservation>,
    after: Option<&[ObservedElement]>,
    original: Option<&serde_json::Value>,
    data: &serde_json::Value,
    wire: &serde_json::Value,
) -> serde_json::Value {
    let Some(original) = original.filter(|value| value.is_object()) else {
        return serde_json::json!({"kind":"unknown","summary":"The action was dispatched; effect evidence is unavailable."});
    };
    let raw_kind = original["kind"].as_str().unwrap_or("unknown");
    // AppKit revises the title bar by itself, so that alone is not this action's effect, unless
    // the action aimed there. A point target stays opaque and reads unknown below.
    let target_in_titlebar = stored.is_none_or(|stored| {
        wire["target"]["elementId"].as_str().or_else(||wire["elementId"].as_str())
            .is_some_and(|id|titlebar_subtree_ids(&stored.elements).contains(id))
    });
    let raw_kind = if original["titlebarChurn"] == true && !target_in_titlebar { "unchanged" } else { raw_kind };
    // A healthy adaptive cap retains the result of a complete final read internally,
    // but intentionally publishes no successor authority. Preserve that observation as
    // scoped no-change evidence while retaining settled=false and requiresObservation.
    let healthy_cap = original["settled"] == false && data["requiresObservation"] == true
        && data["postReadError"].is_null() && data["truncated"].is_null()
        && data["elements"].is_null() && data["observationId"].is_null();
    let complete = stored.is_some_and(|before|before.selector_tree_complete)
        && data["postReadError"].is_null()
        && ((after.is_some() && data["truncated"] == false) || healthy_cap);
    let opaque = effect_target_is_opaque(stored,wire);
    let differences = stored.zip(after)
        .map(|(before,after)|effect_value_differences(&before.elements,after))
        .unwrap_or_default();
    let kind = match raw_kind {
        "changed" if complete || !differences.is_empty() => "changed",
        "unchanged" | "no_visible_change" if complete && !opaque => "no_visible_change",
        _ => "unknown",
    };
    let summary = if kind == "changed" {
        let observed = effect_summary(&differences)
            .unwrap_or_else(||"An accessibility change was observed.".into());
        if complete { observed } else { effect_preview(&format!("{observed} (partial observation)"),160) }
    } else if kind == "no_visible_change" {
        "No visible accessibility change was observed in the completed read.".into()
    } else {
        "The available accessibility evidence could not establish a visible effect.".into()
    };
    // Keep settlement metadata on the internal engine response: batch admission uses it.
    let mut result = original.clone();
    result["kind"] = serde_json::json!(kind);
    result["summary"] = serde_json::json!(summary);
    if let Some(object) = result.as_object_mut() {
        object.remove("titlebarChurn");
    }
    result
}

fn contract_full_effect(
    before: &[ObservedElement],
    before_complete: bool,
    after: Option<&[ObservedElement]>,
    data: &serde_json::Value,
    wire: &serde_json::Value,
    stored: Option<&StoredObservation>,
) -> serde_json::Value {
    // Preserve only the underlying native evidence. Missing is not an unsettled cap.
    let settle_ms = data["effect"]["settleMs"].as_u64();
    let settled = data["effect"]["settled"].as_bool();
    let Some(after) = after.filter(|_| {
        before_complete && data["truncated"] != true && data["postReadError"].is_null()
    }) else {
        return serde_json::json!({"kind":"unknown","summary":"A complete window diff was unavailable.",
            "scope":"full","settleMs":settle_ms,"settled":settled,
            "details":{"complete":false,"settleMs":settle_ms,"settled":settled,"changes":{}}});
    };
    // Internal fingerprints are omitted from serialized ActionResult elements.
    let mut prior_rows = before.to_vec();
    for row in &mut prior_rows { row.identity_hash = 0; row.value_fingerprint = None; }
    let effect = classify_effect(&prior_rows, after, settle_ms.unwrap_or(0), settled.unwrap_or(false));
    let prior = prior_rows.iter().map(|row|(&row.id,row)).collect::<std::collections::HashMap<_,_>>();
    let current = after.iter().map(|row|(&row.id,row)).collect::<std::collections::HashMap<_,_>>();
    let changes = prior.iter().filter_map(|(id,row)|match current.get(id) {
        None => Some(serde_json::json!({"elementId":id,"change":"removed","role":row.role.as_deref().map(|role|effect_preview(role,40))})),
        Some(other) if *row != *other => Some(serde_json::json!({"elementId":id,"change":"changed","role":other.role.as_deref().map(|role|effect_preview(role,40))})),
        _ => None,
    }).chain(current.iter().filter(|(id,_)|!prior.contains_key(*id)).map(|(id,row)|
        serde_json::json!({"elementId":id,"change":"added","role":row.role.as_deref().map(|role|effect_preview(role,40))}))).take(64).collect::<Vec<_>>();
    let values = effect_value_differences(&prior_rows,after);
    let opaque = effect_target_is_opaque(stored,wire);
    let kind = if effect.changed_elements > 0 {"changed"} else if settled == Some(true) && !opaque {"no_visible_change"} else {"unknown"};
    let summary = if kind == "changed" {
        effect_summary(&values).unwrap_or_else(||format!("{} accessibility elements changed.",effect.changed_elements))
    } else if kind == "no_visible_change" {
        "No visible accessibility change was observed.".into()
    } else {
        "The available accessibility evidence could not establish a visible effect.".into()
    };
    serde_json::json!({"kind":kind,"summary":effect_preview(&summary,160),"scope":"full",
        "changedElements":effect.changed_elements,"changes":changes,"settleMs":settle_ms,"settled":settled,
        "details":{"complete":true,"settleMs":settle_ms,"settled":settled,"changes":{"values":values}}})
}
