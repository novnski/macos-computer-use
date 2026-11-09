//! Retained read-only WorkflowAX bridge. Resolving never consumes or renews an authority.
use super::{fail, flag, text};
use crate::*;
use serde_json::{Value, json};
fn description(stored: &StoredObservation, row: &ObservedElement) -> Value {
    let semantic = super::recorder::target(&stored.elements, row);
    let mut element = semantic.clone();
    let fields = element.as_object_mut().expect("target object");
    for key in ["path", "window", "text"] {
        fields.remove(key);
    }
    fields.insert("title".into(), json!(row.title));
    fields.insert("description".into(), json!(row.description));
    fields.insert("secure".into(), json!(row.secure));
    fields.insert("frame".into(), json!(row.frame));
    fields.insert("enabled".into(), json!(row.enabled));
    fields.insert("focused".into(), json!(row.focused));
    fields.insert("actions".into(), json!(row.actions));
    if !row.secure {
        fields.insert("value".into(), json!(row.value));
    }
    let window = stored
        .windows
        .iter()
        .find(|w| semantic["window"]["title"].as_str() == Some(w.title.as_str()));
    let mut path = Vec::new();
    let mut current = Some(row);
    for _ in 0..34 {
        let Some(r) = current else {
            break;
        };
        if r.role.as_deref() == Some("AXWindow") {
            break;
        }
        path.push(
            stored
                .elements
                .iter()
                .filter(|other| other.parent_id == r.parent_id)
                .position(|other| other.id == r.id)
                .unwrap_or(0),
        );
        current = r
            .parent_id
            .as_ref()
            .and_then(|id| stored.elements.iter().find(|r| &r.id == id));
    }
    path.reverse();
    if let (Some(frame), Some(window)) = (row.frame, window) {
        element["relativeFrame"] = json!({"x":frame.x-window.bounds.x,"y":frame.y-window.bounds.y,"width":frame.width,"height":frame.height});
    }
    json!({"found":true,"app":stored.app,"elementId":row.id,"element":element,"window":window.map(|w|json!({"title":w.title,"windowId":w.window_id,"frame":{"x":w.bounds.x,"y":w.bounds.y,"width":w.bounds.width,"height":w.bounds.height},"role":"AXWindow"})),"path":semantic["path"],"indexPath":path})
}
fn snapshot(stored: &StoredObservation, id: &str) -> Observation {
    Observation {
        authority_mode: stored.authority_mode,
        focus_guard_events: Vec::new(),
        observation_id: id.into(),
        observed_at: String::new(),
        expires_in_ms: 0,
        app: stored.app.clone(),
        intervention: stored.intervention.clone(),
        elements: stored.elements.clone(),
        windows: stored.windows.clone(),
        native_blockers: Vec::new(),
        blocker_scan: None,
        distractions: Vec::new(),
        truncated: !stored.selector_tree_complete,
        elapsed_ms: 0.0,
        content_policy: String::new(),
        app_unresponsive: None,
        truncated_by_time: false,
        web_accessibility: None,
    }
}
impl LocalEngine {
    pub(super) fn workflow_describe(
        &self,
        args: &Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        let stored = self.observation_store().get(text(args, "observationId"))?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let row = if let Some(id) = args["elementId"].as_str() {
            stored.elements.iter().find(|r| r.id == id)
        } else if flag(args, "focused", false) {
            let rows = stored
                .elements
                .iter()
                .filter(|r| r.focused == Some(true))
                .collect::<Vec<_>>();
            if rows.len() > 1 {
                return Err(fail("target_ambiguous", "Focused element is ambiguous"));
            }
            rows.first().copied()
        } else if let (Some(x), Some(y)) = (args["x"].as_f64(), args["y"].as_f64()) {
            if !x.is_finite() || !y.is_finite() {
                return Err(fail("invalid_input", "Point must be finite"));
            }
            stored
                .elements
                .iter()
                .filter(|r| {
                    r.frame.is_some_and(|f| {
                        x >= f.x && y >= f.y && x <= f.x + f.width && y <= f.y + f.height
                    })
                })
                .max_by_key(|r| r.depth)
        } else {
            return Err(fail(
                "invalid_input",
                "Supply elementId, focused, or x and y",
            ));
        };
        let Some(row) = row else {
            return Ok(json!({"found":false,"app":stored.app}));
        };
        let mut result = description(&stored, row);
        if let (Some(x), Some(y)) = (args["x"].as_f64(), args["y"].as_f64()) {
            result["point"] = json!({"x":x,"y":y});
            if let Some(frame) = result["window"]["frame"].as_object() {
                result["relativePoint"] = json!({"x":x-frame["x"].as_f64().unwrap_or(0.0),"y":y-frame["y"].as_f64().unwrap_or(0.0)});
            }
        }
        Ok(result)
    }
    pub(super) fn workflow_resolve(
        &self,
        args: &Value,
        control: &RequestControl,
    ) -> Result<Value, EngineError> {
        let id = text(args, "observationId");
        let stored = self.observation_store().get(id)?;
        self.require_operator(control, &stored.app)?;
        self.interventions.validate(&stored.intervention)?;
        let target = args
            .get("target")
            .ok_or_else(|| fail("invalid_input", "target is required"))?;
        let observation = snapshot(&stored, id);
        match super::resolve::select(&observation, target, args.get("cache")) {
            Ok((row, strategy, cache_state, fallback, _)) => {
                let mut result = description(&stored, &row);
                result["resolved"] = json!(true);
                result["strategy"] = json!(strategy);
                result["windowFallback"] = json!(fallback);
                result["tried"] = if cache_state == "stale" {
                    json!([{"strategy":"cache","matches":0,"verdict":"stale"}])
                } else {
                    json!([])
                };
                Ok(result)
            }
            Err(error)
                if ["target_not_found", "target_ambiguous", "window_not_found"]
                    .contains(&error.code()) =>
            {
                Ok(
                    json!({"resolved":false,"code":error.code(),"windows":stored.windows,"tried":[],"candidates":stored.elements.iter().filter(|r|r.role.as_deref()==target["role"].as_str()).take(8).map(|r|{let mut target=super::recorder::target(&stored.elements,r);if !r.secure{target["value"]=json!(r.value);}target}).collect::<Vec<_>>()}),
                )
            }
            Err(error) => Err(error),
        }
    }
}
