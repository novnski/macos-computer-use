fn validate_batch_expectation(
    raw: &serde_json::Value,
    initial: &StoredObservation,
) -> Result<(), EngineError> {
    let expectation = contract_expectation::Expectation::parse(raw.clone(), initial)?;
    if let Some(wait) = expectation.wait {
        let condition = serde_json::from_value(wait)
            .map_err(|error| EngineError::InvalidExpectation(error.to_string()))?;
        // Validate only the condition here. Its edge baseline is still taken immediately before
        // the relevant action, not while the entire batch is being admitted.
        validate_compatibility_wait(&CompatibilityWaitOptions {
            target: Some(AppTarget::Pid { pid: initial.app.pid }),
            conditions: vec![condition],
            mode: WaitMode::Any,
            timeout_ms: expectation.timeout_ms.ceil() as u64,
            recheck_ms: 50,
            observe: false,
            limit: 1_200,
            depth: 30,
        })
        .map_err(|error| EngineError::InvalidExpectation(error.to_string()))?;
    }
    Ok(())
}

fn validate_batch_declaration(
    step: &serde_json::Value,
    initial: &StoredObservation,
    window_id: Option<u32>,
) -> Result<(), EngineError> {
    let kind = saved_workflow::text(step, "type");
    let keys = match kind {
        "click" => &[
            "elementId",
            "textId",
            "markId",
            "x",
            "y",
            "target",
            "button",
            "count",
            "key",
            "durationMs",
            "pointerRoute",
            "backgroundModifier",
        ][..],
        "set_value" => &["elementId", "text"][..],
        "type_text" => &[
            "text",
            "target",
            "mode",
            "overwrite",
            "disableSubstitutions",
            "textRoute",
        ][..],
        "press_key" => &["key", "durationMs", "target"][..],
        "scroll" => &[
            "elementId",
            "textId",
            "markId",
            "x",
            "y",
            "direction",
            "amount",
        ][..],
        "drag" => &[
            "x",
            "y",
            "to_x",
            "to_y",
            "points",
            "pointerRoute",
            "backgroundModifier",
        ][..],
        "move" => &["elementId", "x", "y", "durationMs", "pointerRoute"][..],
        "wait" => &["ms"][..],
        "capture" => &["windowId", "limit", "depth"][..],
        _ => {
            return Err(saved_workflow::fail(
                "invalid_step",
                "Unknown batch step type",
            ));
        }
    };
    let object = step
        .as_object()
        .ok_or_else(|| saved_workflow::fail("invalid_step", "Every step must be an object"))?;
    for key in object.keys() {
        if key == "type"
            || keys.contains(&key.as_str())
            || !["wait", "capture"].contains(&kind)
                && ["delivery", "expect", "settleMs", "effect"].contains(&key.as_str())
        {
            continue;
        }
        return Err(saved_workflow::fail(
            "invalid_step",
            "A step contains an unsupported argument",
        ));
    }
    if step
        .get("target")
        .is_some_and(|v| !v.is_null() && v != "focused")
    {
        return Err(saved_workflow::fail(
            "invalid_step",
            "target accepts only focused",
        ));
    }
    for (key, max, empty) in match kind {
        "set_value" => vec![("text", crate::SET_VALUE_TEXT_MAX_LENGTH, true)],
        "type_text" => vec![("text", 100000, false)],
        "press_key" => vec![("key", 100, false)],
        _ => Vec::new(),
    } {
        if step[key]
            .as_str()
            .is_none_or(|s| (!empty && s.is_empty()) || s.chars().count() > max)
        {
            return Err(saved_workflow::fail(
                "invalid_step",
                "Required action text is missing or exceeds its limit",
            ));
        }
    }
    if step.get("durationMs").is_some_and(|v| {
        v.as_u64()
            .is_none_or(|n| n > if kind == "move" { 10000 } else { 120000 })
    }) || step
        .get("count")
        .is_some_and(|v| v.as_u64().is_none_or(|n| !(1..=3).contains(&n)))
        || step
            .get("amount")
            .is_some_and(|v| v.as_u64().is_none_or(|n| !(1..=3000).contains(&n)))
    {
        return Err(saved_workflow::fail(
            "invalid_step",
            "Invalid duration, click count or scroll amount",
        ));
    }
    if step.get("effect").is_some_and(|v| v != "full") {
        return Err(saved_workflow::fail(
            "invalid_step",
            "effect accepts only full",
        ));
    }
    let targets = ["elementId", "textId", "markId"]
        .iter()
        .filter(|k| step.get(**k).is_some_and(|v| !v.is_null()))
        .count()
        + usize::from(step.get("x").is_some() || step.get("y").is_some())
        + usize::from(step["target"] == "focused");
    if ["click", "scroll", "move"].contains(&kind) && targets != 1 {
        return Err(saved_workflow::fail(
            "invalid_step",
            "Pointer steps require exactly one target",
        ));
    }
    if kind == "drag"
        && step.get("points").is_some()
        && ["x", "y", "to_x", "to_y"]
            .iter()
            .any(|k| step.get(*k).is_some())
    {
        return Err(saved_workflow::fail(
            "invalid_step",
            "Supply a drag path or endpoints, never both",
        ));
    }
    if let Some(id) = step["elementId"].as_str()
        && !initial.elements.iter().any(|r| r.id == id) {
            return Err(saved_workflow::fail(
                "unknown_element",
                "The element was not in the authorizing observation",
            ));
        }
    if kind == "capture" {
        for (key, max) in [("limit", 2000), ("depth", 30)] {
            if step
                .get(key)
                .is_some_and(|v| v.as_u64().is_none_or(|n| n == 0 || n > max))
            {
                return Err(saved_workflow::fail(
                    "invalid_step",
                    "Invalid capture limit or depth",
                ));
            }
        }
    }
    let mut points = Vec::new();
    for (x, y) in [("x", "y"), ("to_x", "to_y")] {
        if step.get(x).is_some() || step.get(y).is_some() {
            points.push((step[x].as_f64(), step[y].as_f64()));
        }
    }
    if let Some(path) = step["points"].as_array() {
        if !(2..=20).contains(&path.len()) {
            return Err(saved_workflow::fail(
                "invalid_step",
                "A drag path takes2-20points",
            ));
        }
        for point in path {
            points.push((
                point["x"].as_f64().or(point[0].as_f64()),
                point["y"].as_f64().or(point[1].as_f64()),
            ));
        }
    }
    for (x, y) in points {
        let (x, y) = x
            .zip(y)
            .filter(|(x, y)| x.is_finite() && y.is_finite() && x.abs() <= 1e7 && y.abs() <= 1e7)
            .ok_or_else(|| {
                saved_workflow::fail("invalid_step", "Coordinates must be finite complete pairs")
            })?;
        if !initial.windows.iter().any(|w| {
            window_id.is_none_or(|id| w.window_id == id) && batch_window_contains(w.bounds, x, y)
        }) {
            return Err(saved_workflow::fail(
                "outside_app_window",
                "A coordinate is outside the authorizing app window",
            ));
        }
    }
    Ok(())
}
fn batch_window_contains(frame: WindowBounds, x: f64, y: f64) -> bool {
    x >= frame.x && y >= frame.y && x <= frame.x + frame.width && y <= frame.y + frame.height
}
fn batch_window_same(a: WindowBounds, b: WindowBounds) -> bool {
    (a.x - b.x).abs() <= 1.0
        && (a.y - b.y).abs() <= 1.0
        && (a.width - b.width).abs() <= 1.0
        && (a.height - b.height).abs() <= 1.0
}
fn validate_batch_target(
    initial: &StoredObservation,
    current: &StoredObservation,
    selector: Option<&ObservedElement>,
    step: &serde_json::Value,
    index: usize,
) -> Result<Option<String>, (String, serde_json::Value)> {
    use serde_json::json;
    let stale = |reason: &str| {
        (
            "stale_target".into(),
            json!({"index":index,"reason":reason}),
        )
    };
    let id = if let Some(old) = selector {
        // IDs derive from CFEqual; a hash by itself is not a unique native identity.
        let mut matches = current.elements.iter().filter(|row|
            row.id == old.id && row.identity_hash == old.identity_hash
        );
        let row = matches.next().ok_or_else(|| stale("vanished"))?;
        if matches.next().is_some() { return Err(stale("changed")); }
        if row.role != old.role || row.title != old.title {
            return Err(stale("changed"));
        }
        if let Some(before) = old.frame {
            let now = row.frame.ok_or_else(|| stale("vanished"))?;
            if (before.x - now.x).abs() > 1.0
                || (before.y - now.y).abs() > 1.0
                || now.width < 1.0
                || now.height < 1.0
            {
                return Err(stale("moved"));
            }
        }
        Some(row.id.clone())
    } else {
        None
    };
    let mut points = Vec::new();
    for (x, y) in [("x", "y"), ("to_x", "to_y")] {
        if let (Some(x), Some(y)) = (step[x].as_f64(), step[y].as_f64()) {
            points.push((x, y));
        }
    }
    for point in step["points"].as_array().into_iter().flatten() {
        if let (Some(x), Some(y)) = (
            point["x"].as_f64().or(point[0].as_f64()),
            point["y"].as_f64().or(point[1].as_f64()),
        ) {
            points.push((x, y));
        }
    }
    for (x, y) in points {
        let observed = initial
            .windows
            .iter()
            .filter(|w| batch_window_contains(w.bounds, x, y))
            .collect::<Vec<_>>();
        let front = current
            .windows
            .iter()
            .find(|w| batch_window_contains(w.bounds, x, y))
            .ok_or_else(|| stale("window_closed"))?;
        if !observed
            .iter()
            .any(|w| batch_window_same(w.bounds, front.bounds))
        {
            let reason = if observed.iter().any(|w| {
                current
                    .windows
                    .iter()
                    .any(|c| batch_window_same(c.bounds, w.bounds))
            }) {
                "window_covered"
            } else {
                "window_moved"
            };
            return Err(stale(reason));
        }
    }
    Ok(id)
}
