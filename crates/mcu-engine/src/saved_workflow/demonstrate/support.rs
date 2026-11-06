use super::*;
pub(super) fn record_window_changes(
    previous: &Observation,
    current: &Observation,
    steps: &mut [Value],
    trigger: Option<(usize, Instant)>,
) {
    let Some((index, at)) = trigger.filter(|(_, at)| at.elapsed() <= Duration::from_millis(1500))
    else {
        return;
    };
    let _ = at;
    let Some(step) = steps.get_mut(index) else {
        return;
    };
    for window in &current.windows {
        if previous
            .windows
            .iter()
            .any(|w| w.window_id == window.window_id)
            || window.title.is_empty()
        {
            continue;
        }
        if !step["expect"].is_object() {
            step["expect"] = json!({"conditions":[]});
        }
        if let Some(conditions) = step["expect"]["conditions"]
            .as_array_mut()
            .filter(|c| c.len() < 8)
        {
            conditions
                .push(json!({"kind":"window","event":"created","title":window.title,"exact":true}));
        }
    }
}
#[cfg(target_os = "macos")]
pub(super) fn push_edit(mut edit: Edit, steps: &mut Vec<Value>) {
    if steps.len() >= 500 {
        return;
    }
    if !flag(&edit.step, "secret", false) {
        edit.step["expect"] = json!({"conditions":[],"target":{"value":edit.value}});
        edit.step["value"] = json!(edit.value);
    }
    if steps.last().is_some_and(|last| {
        last["do"] == "click"
            && last["target"] == edit.step["target"]
            && last.get("expect").is_none_or(Value::is_null)
    }) {
        steps.pop();
    }
    steps.push(edit.step);
}
#[cfg(target_os = "macos")]
pub(super) fn sweep_inputs(
    previous: &Observation,
    current: &Observation,
    events: &[native_demo::Event],
    app: &str,
    edits: &mut HashMap<u64, Edit>,
    order: &mut u64,
) {
    for row in &current.elements {
        if !matches!(
            row.role.as_deref(),
            Some("AXTextField" | "AXTextArea" | "AXComboBox" | "AXSearchField")
        ) && !row.secure
        {
            continue;
        }
        let changed = if row.secure {
            events.iter().any(|e|matches!(e,native_demo::Event::Notification{identity,name,..}if *identity==row.identity_hash&&name=="AXValueChanged"))
        } else {
            previous
                .elements
                .iter()
                .find(|r| r.identity_hash == row.identity_hash)
                .is_some_and(|old| old.value != row.value)
        };
        if !changed {
            continue;
        }
        let edit=edits.entry(row.identity_hash).or_insert_with(||{*order+=1;Edit{step:json!({"do":"set_value","app":app,"target":recorder::target(&current.elements,row),"secret":row.secure}),value:String::new(),last:Instant::now(),order:*order}});
        if !row.secure {
            edit.value = row.value.clone().unwrap_or_default();
        }
        edit.last = Instant::now();
    }
}
#[cfg(target_os = "macos")]
pub(super) fn flush_edits(
    edits: &mut HashMap<u64, Edit>,
    steps: &mut Vec<Value>,
    keep: Option<u64>,
) {
    let ids = edits
        .keys()
        .copied()
        .filter(|id| Some(*id) != keep)
        .collect::<Vec<_>>();
    let mut ready = ids
        .into_iter()
        .filter_map(|id| edits.remove(&id))
        .collect::<Vec<_>>();
    ready.sort_by_key(|e| e.order);
    for edit in ready {
        push_edit(edit, steps);
    }
}

/// A secure field's value is never read, so `AXValueChanged` is the only evidence of an edit, and
/// one entry can raise it several times. Adjacent secret edits of one target are one entry: replay
/// hands that step to the user either way. Any other step between them keeps both. Returns a count.
#[cfg(target_os = "macos")]
pub(super) fn merge_repeated_secret_edits(steps: &mut Vec<Value>) -> usize {
    let before = steps.len();
    steps.dedup_by(|later, earlier| {
        later["do"] == "set_value"
            && earlier["do"] == "set_value"
            && flag(later, "secret", false)
            && flag(earlier, "secret", false)
            && later["target"] == earlier["target"]
    });
    before - steps.len()
}

#[cfg(target_os = "macos")]
pub(super) fn stamp_steps(steps: &mut [Value], started: Instant) {
    for step in steps {
        if step.get("_t").is_none() {
            step["_t"] = json!(started.elapsed().as_millis() as u64);
        }
    }
}
