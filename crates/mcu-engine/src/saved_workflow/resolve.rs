use super::{fail, flag, number, text};
use crate::*;
use serde_json::{Value, json};
pub(crate) struct Resolved {
    pub(crate) observation: Observation,
    pub(crate) element: Option<ObservedElement>,
    pub(crate) strategy: String,
    pub(crate) cache_state: String,
    pub(crate) window_fallback: bool,
    pub(crate) cache: Value,
    pub(crate) visual_id: Option<String>,
    pub(crate) point: Option<[f64; 2]>,
    pub(crate) window_id: Option<u32>,
    pub(crate) focus_guard_events: Vec<Value>,
}
pub(crate) fn name(row: &ObservedElement) -> &str {
    row.title
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(row.description.as_deref().filter(|s| !s.is_empty()))
        .or(row.text.as_deref())
        .unwrap_or("")
}
pub(crate) fn target_point(
    observation: &Observation,
    target: &Value,
) -> Result<[f64; 2], EngineError> {
    if flag(target, "fragile", false) {
        let windows = observation
            .windows
            .iter()
            .filter(|w| target["window"]["title"].as_str() == Some(w.title.as_str()))
            .collect::<Vec<_>>();
        let [window] = windows.as_slice() else {
            return Err(fail(
                "window_not_found",
                "Fragile target requires its exact unique window",
            ));
        };
        let x = target["point"]["x"].as_f64().unwrap_or(f64::NAN);
        let y = target["point"]["y"].as_f64().unwrap_or(f64::NAN);
        if !x.is_finite()
            || !y.is_finite()
            || x < 0.0
            || y < 0.0
            || x >= window.bounds.width
            || y >= window.bounds.height
        {
            return Err(fail(
                "target_not_found",
                "Fragile target is outside the current window",
            ));
        }
        return Ok([window.bounds.x + x, window.bounds.y + y]);
    }
    let (row, _, _, _, _) = select(observation, target, None)?;
    let frame = row
        .frame
        .ok_or_else(|| fail("target_not_found", "Target has no point frame"))?;
    Ok([frame.x + frame.width / 2.0, frame.y + frame.height / 2.0])
}
fn window<'a>(
    rows: &'a [ObservedElement],
    row: &'a ObservedElement,
) -> Option<&'a ObservedElement> {
    let mut current = Some(row);
    for _ in 0..34 {
        let r = current?;
        if r.role.as_deref() == Some("AXWindow") {
            return Some(r);
        }
        current = r
            .parent_id
            .as_ref()
            .and_then(|id| rows.iter().find(|r| &r.id == id));
    }
    None
}
fn same_role(row: &ObservedElement, target: &Value) -> bool {
    (text(target, "role").is_empty() || row.role.as_deref() == Some(text(target, "role")))
        && (text(target, "subrole").is_empty()
            || row.subrole.as_deref() == Some(text(target, "subrole")))
}
fn path_indices(rows: &[ObservedElement], row: &ObservedElement) -> Vec<usize> {
    let mut result = Vec::new();
    let mut current = Some(row);
    for _ in 0..34 {
        let Some(r) = current else {
            break;
        };
        if r.role.as_deref() == Some("AXWindow") {
            break;
        }
        result.push(
            rows.iter()
                .filter(|other| other.parent_id == r.parent_id)
                .position(|other| other.id == r.id)
                .unwrap_or(0),
        );
        current = r
            .parent_id
            .as_ref()
            .and_then(|id| rows.iter().find(|r| &r.id == id));
    }
    result.reverse();
    result
}
fn cache_valid(rows: &[ObservedElement], row: &ObservedElement, cache: &Value) -> bool {
    if row.role.as_deref() != cache["role"].as_str()
        || row.subrole.as_deref() != cache["subrole"].as_str()
        || row.identifier.as_deref() != cache["identifier"].as_str()
        || name(row) != text(cache, "name")
    {
        return false;
    }
    if let Some(size) = cache.get("size").filter(|v| v.is_object()) {
        let Some(frame) = row.frame else {
            return false;
        };
        let Some(width) = size["width"].as_f64().filter(|n| n.is_finite()) else {
            return false;
        };
        let Some(height) = size["height"].as_f64().filter(|n| n.is_finite()) else {
            return false;
        };
        if (frame.width - width).abs() > 2.0 || (frame.height - height).abs() > 2.0 {
            return false;
        }
    }
    serde_json::to_value(path_indices(rows, row)).ok().as_ref() == cache.get("indexPath")
}
fn make_cache(rows: &[ObservedElement], row: &ObservedElement, strategy: &str) -> Value {
    json!({"strategy":strategy,"windowTitle":window(rows,row).and_then(|w|w.title.as_deref()).unwrap_or(""),"indexPath":path_indices(rows,row),"role":row.role,"subrole":row.subrole,"identifier":row.identifier,"name":name(row),"size":row.frame.map(|f|json!({"width":f.width,"height":f.height})),"validatedAt":chrono::Utc::now().to_rfc3339()})
}
pub(crate) fn select(
    observation: &Observation,
    target: &Value,
    cache: Option<&Value>,
) -> Result<(ObservedElement, String, String, bool, Value), EngineError> {
    if observation.truncated
        || observation.truncated_by_time
        || observation.app_unresponsive.is_some()
    {
        return Err(fail(
            "target_not_found",
            "Target resolution needs a complete fresh observation",
        ));
    }
    let wanted = target["window"]
        .as_str()
        .or(target["window"]["title"].as_str())
        .unwrap_or("");
    let matching = observation
        .windows
        .iter()
        .filter(|w| wanted.is_empty() || w.title == wanted)
        .collect::<Vec<_>>();
    let (window_titles, fallback) = match matching.as_slice() {
        [] if observation.windows.len() == 1 => (vec![observation.windows[0].title.as_str()], true),
        [] => return Err(fail("window_not_found", "Recorded window was not found")),
        _ => (
            matching
                .iter()
                .map(|w| w.title.as_str())
                .collect::<Vec<_>>(),
            false,
        ),
    };
    let rows = &observation.elements;
    let eligible = rows
        .iter()
        .filter(|r| {
            same_role(r, target)
                && window(rows, r).is_some_and(|w| {
                    w.title
                        .as_deref()
                        .is_some_and(|title| window_titles.contains(&title))
                })
        })
        .collect::<Vec<_>>();
    let mut ambiguous = false;
    let cache_state = if cache.is_some() { "stale" } else { "none" };
    let result = |row: &ObservedElement, strategy: &str, cache_state: &str| {
        (
            row.clone(),
            strategy.into(),
            cache_state.into(),
            fallback,
            make_cache(rows, row, strategy),
        )
    };
    if let Some(id) = target["elementId"].as_str() {
        let candidates = eligible
            .iter()
            .filter(|r| r.id == id)
            .copied()
            .collect::<Vec<_>>();
        if let [row] = candidates.as_slice() {
            return Ok(result(row, "element", "none"));
        }
        return Err(fail(
            "target_not_found",
            "The current element id does not resolve",
        ));
    }
    if let Some(cache) = cache {
        let candidates = eligible
            .iter()
            .filter(|r| {
                window(rows, r).and_then(|w| w.title.as_deref()) == cache["windowTitle"].as_str()
                    && cache_valid(rows, r, cache)
            })
            .copied()
            .collect::<Vec<_>>();
        if let [row] = candidates.as_slice() {
            return Ok(result(row, "cache", "hit"));
        }
    }
    if let Some(identifier) = target["identifier"].as_str().filter(|s| !s.is_empty()) {
        let candidates = eligible
            .iter()
            .filter(|r| r.identifier.as_deref() == Some(identifier))
            .copied()
            .collect::<Vec<_>>();
        match candidates.as_slice() {
            [row] => return Ok(result(row, "identifier", cache_state)),
            [] => {}
            _ => ambiguous = true,
        }
    }
    if !text(target, "name").is_empty() {
        let candidates = eligible
            .iter()
            .filter(|r| name(r) == text(target, "name"))
            .copied()
            .collect::<Vec<_>>();
        match candidates.as_slice() {
            [row] => return Ok(result(row, "role_name", cache_state)),
            [] => {}
            _ => ambiguous = true,
        }
    }
    if let Some(path) = target["path"].as_array() {
        let mut parents = rows
            .iter()
            .filter(|r| {
                r.role.as_deref() == Some("AXWindow")
                    && r.title
                        .as_deref()
                        .is_some_and(|title| window_titles.contains(&title))
            })
            .collect::<Vec<_>>();
        let mut levels = path.clone();
        levels.push(target.clone());
        for level in &levels {
            let mut next = Vec::new();
            for parent in &parents {
                let children = rows
                    .iter()
                    .filter(|r| r.parent_id.as_ref() == Some(&parent.id) && same_role(r, level))
                    .collect::<Vec<_>>();
                let identified = children
                    .iter()
                    .filter(|r| {
                        !text(level, "identifier").is_empty()
                            && r.identifier.as_deref() == Some(text(level, "identifier"))
                    })
                    .copied()
                    .collect::<Vec<_>>();
                let named = children
                    .iter()
                    .filter(|r| !text(level, "name").is_empty() && name(r) == text(level, "name"))
                    .copied()
                    .collect::<Vec<_>>();
                if identified.len() == 1 {
                    next.extend(identified);
                } else if named.len() == 1 {
                    next.extend(named);
                } else if let Some(row) = children.get(number(level, "index", 0) as usize) {
                    next.push(*row);
                }
            }
            parents = next;
        }
        let candidates = parents
            .into_iter()
            .filter(|r| same_role(r, target))
            .collect::<Vec<_>>();
        match candidates.as_slice() {
            [row] => return Ok(result(row, "ancestor_path", cache_state)),
            [] => {}
            _ => ambiguous = true,
        }
    }
    Err(fail(
        if ambiguous {
            "target_ambiguous"
        } else {
            "target_not_found"
        },
        if ambiguous {
            "Several controls match; nothing was dispatched"
        } else {
            "No control matches the recorded target"
        },
    ))
}
mod live;
