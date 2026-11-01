// Internal presentation hint only. The stored observation and all JS results keep native order.
fn action_new_element_ids(stored: Option<&StoredObservation>, data: &serde_json::Value) -> Option<Vec<String>> {
    use std::collections::HashSet;

    let stored = stored.filter(|stored| stored.selector_tree_complete)?;
    if data["truncated"] != false || data.get("postReadError").is_some_and(|value| !value.is_null()) {
        return None;
    }
    let mut before = HashSet::new();
    if !stored.elements.iter().all(|element| before.insert(element.id.as_str())) {
        return None;
    }
    let mut seen = HashSet::new();
    let mut added = Vec::new();
    for row in data["elements"].as_array()? {
        let id = row["id"].as_str()?;
        if id.is_empty() || !seen.insert(id) { return None; }
        if !before.contains(id) { added.push(id.to_owned()); }
    }
    (!added.is_empty()).then_some(added)
}
