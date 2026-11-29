//! The resumable checkpoint of the offline iteration controller: the state schema, the lock
//! directory around every read-modify-write, the checkpointed analysis it must agree with, and
//! the watcher log cursor.
use super::files::{self, failure};
use super::js::{self, Json};
use super::value::{
    self, Outcome, hex64, includes, is, list, need, safe_integer, serialize, strings, text,
};
use regex::Regex;
use std::{fs, io};

const ATTENTION: [&str; 3] = [
    "stop_for_infrastructure",
    "review_regressions",
    "stop_budget",
];

/// Whether a stop recommendation needs the operator's attention.
pub fn needs_attention(recommendation: Option<&Json>) -> bool {
    recommendation
        .and_then(Json::as_str)
        .is_some_and(|name| ATTENTION.contains(&name))
}

pub fn new_state(plan: &Json) -> Json {
    value::object(vec![
        ("schemaVersion", Json::Number(1.0)),
        ("planDigest", Json::string(text(plan, "digest"))),
        ("completedTasks", Json::Array(Vec::new())),
        ("status", Json::string("planned")),
        ("attention", Json::Bool(false)),
        ("cursors", Json::Object(Vec::new())),
        ("events", Json::Array(Vec::new())),
    ])
}

fn no_repeats(items: &[Json]) -> bool {
    value::distinct(items).len() == items.len()
}

fn valid_event(event: &Json, cursors: &Json) -> bool {
    let kind = text(event, "kind");
    let source = event.get("source").and_then(Json::as_str);
    let cursor = source.and_then(|source| cursors.get(source));
    hex64(event.get("id"))
        && matches!(
            event.get("kind").and_then(Json::as_str),
            Some("progress" | "problem" | "runner_exited" | "stalled" | "heartbeat")
        )
        && matches!(event.get("detail"), Some(Json::String(detail)) if value::units(detail) <= 1000)
        && cursor.is_some_and(|cursor| {
            safe_integer(event.get("offset"))
                && value::number(event, "offset") >= 0.0
                && value::number(event, "offset") < value::number(cursor, "bytes")
        })
        && event.get("shouldStop") == Some(&Json::Bool(kind == "problem" || kind == "stalled"))
}

/// The state schema. `Err` is a failure the JavaScript runtime words, such as reading a member
/// of `null`.
fn valid_schema(state: &Json, plan: &Json) -> Outcome<bool> {
    if *state == Json::Null {
        return Err("null is not an object (evaluating 'state.schemaVersion')".into());
    }
    let (
        Some(Json::Array(completed)),
        Some(Json::Array(events)),
        Some(cursors @ Json::Object(entries)),
    ) = (
        state.get("completedTasks"),
        state.get("events"),
        state.get("cursors"),
    )
    else {
        return Ok(false);
    };
    let attention = state.get("attention");
    Ok(state.get("schemaVersion") == Some(&Json::Number(1.0))
        && is(state.get("planDigest"), text(plan, "digest"))
        && no_repeats(completed)
        && completed
            .iter()
            .all(|key| includes(list(plan, "tasks"), key))
        && matches!(attention, Some(Json::Bool(_)))
        && matches!(
            state.get("status").and_then(Json::as_str),
            Some("planned" | "in_progress" | "complete")
        )
        && entries.iter().all(|(_, cursor)| {
            safe_integer(cursor.get("bytes"))
                && value::number(cursor, "bytes") >= 0.0
                && hex64(cursor.get("sha256"))
        })
        && events.iter().all(|event| valid_event(event, cursors))
        && no_repeats(
            &events
                .iter()
                .map(|event| Json::string(text(event, "id")))
                .collect::<Vec<_>>(),
        )
        && (attention == Some(&Json::Bool(true))
            || !events
                .iter()
                .any(|event| event.get("shouldStop") == Some(&Json::Bool(true)))))
}

/// A state with completed tasks must point at the analysis that established them, and agree
/// with it.
fn checkpoint(state: &Json, plan: &Json) -> Outcome<()> {
    let completed = list(state, "completedTasks");
    let Some(reference) = state.get("analysis") else {
        return need(
            completed.is_empty() && is(state.get("status"), "planned"),
            "state completion requires a checkpointed analysis",
        );
    };
    need(
        js::truthy(Some(reference))
            && matches!(reference.get("path"), Some(Json::String(_)))
            && hex64(reference.get("sha256")),
        "invalid checkpoint analysis reference",
    )?;
    let path = text(reference, "path");
    let info = fs::symlink_metadata(path).map_err(|error| failure(&error, "lstat", path))?;
    need(
        info.file_type().is_file(),
        "checkpoint analysis must be a regular file",
    )?;
    // An analysis combines several bounded inputs and may be larger than one input.
    let bytes = fs::read(path).map_err(|error| failure(&error, "open", path))?;
    need(
        value::hash(&bytes) == text(reference, "sha256"),
        "checkpoint analysis bytes changed; inspect before resuming",
    )?;
    let saved = files::parse(&String::from_utf8_lossy(&bytes))?;
    if saved == Json::Null {
        return Err("null is not an object (evaluating 'checkpoint.schemaVersion')".into());
    }
    let saved_tasks = list(&saved, "completedTasks");
    let agrees = saved.get("schemaVersion") == Some(&Json::Number(1.0))
        && is(saved.get("planDigest"), text(plan, "digest"))
        && is(saved.get("digest"), &value::digest_without(&saved))
        && matches!(saved.get("completedTasks"), Some(Json::Array(_)))
        && saved_tasks.len() == completed.len()
        && completed.iter().all(|task| includes(saved_tasks, task))
        && is(
            state.get("status"),
            if js::truthy(saved.get("complete")) {
                "complete"
            } else {
                "in_progress"
            },
        );
    need(agrees, "state disagrees with its checkpointed analysis")?;
    if state.get("attention") != Some(&Json::Bool(true)) {
        let Some(stop) = saved.get("stop").filter(|stop| **stop != Json::Null) else {
            return Err(
                "undefined is not an object (evaluating 'checkpoint.stop.recommendation')".into(),
            );
        };
        need(
            !needs_attention(stop.get("recommendation")),
            "state disagrees with its checkpointed analysis",
        )?;
    }
    Ok(())
}

fn locked<T>(
    file: &str,
    lock: &str,
    plan: &Json,
    operation: impl FnOnce(&mut Json) -> Outcome<T>,
) -> Outcome<T> {
    let owner = format!("{lock}/owner.json");
    let record = value::object(vec![
        ("pid", Json::Number(f64::from(std::process::id()))),
        ("planDigest", Json::string(text(plan, "digest"))),
    ]);
    files::write_new(&owner, serialize(&record).as_bytes())
        .map_err(|error| failure(&error, "open", &owner))?;
    let mut state = match fs::symlink_metadata(file) {
        Ok(info) => {
            need(info.file_type().is_file(), "state must be a regular file")?;
            files::json_input(file)?.0
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => new_state(plan),
        Err(error) => return Err(failure(&error, "lstat", file)),
    };
    need(
        valid_schema(&state, plan)?,
        "state does not belong to this plan or has an invalid schema",
    )?;
    checkpoint(&state, plan)?;
    let result = operation(&mut state)?;
    let temp = files::temporary(file);
    let written = files::write_new(&temp, serialize(&state).as_bytes())
        .map_err(|error| failure(&error, "open", &temp))
        .and_then(|()| fs::rename(&temp, file).map_err(|error| failure(&error, "rename", &temp)));
    let _ = fs::remove_file(&temp);
    written.map(|()| result)
}

/// Runs `operation` on the state under its lock directory, then replaces the state file
/// atomically. Nothing is written when validation or the operation fails. The lock is
/// released either way.
pub fn with_state<T>(
    file: &str,
    plan: &Json,
    operation: impl FnOnce(&mut Json) -> Outcome<T>,
) -> Outcome<T> {
    let folder = value::dirname(file);
    fs::create_dir_all(&folder).map_err(|error| failure(&error, "mkdir", &folder))?;
    let lock = format!("{file}.lock");
    fs::create_dir(&lock).map_err(|_| {
        format!("state locked: {lock}; inspect its owner before removing a stale lock")
    })?;
    let result = locked(file, &lock, plan, operation);
    let _ = fs::remove_file(format!("{lock}/owner.json"));
    let _ = fs::remove_dir_all(&lock);
    result
}

/// `parseEvents`: reads the complete lines after this log's cursor, records every `EVENT` line
/// once and moves the cursor. A log that is shorter than its cursor, or whose earlier bytes
/// changed, is refused.
pub fn parse_events(state: &mut Json, source: &str, log: &str) -> Outcome<Vec<Json>> {
    let bytes = log.as_bytes();
    let prefix_hash = |end: usize| value::hash(String::from_utf8_lossy(&bytes[..end]).as_bytes());
    let prior = state.get("cursors").and_then(|cursors| cursors.get(source));
    let (start, start_hash) = match prior {
        Some(cursor) => (
            value::number(cursor, "bytes"),
            text(cursor, "sha256").to_owned(),
        ),
        None => (0.0, value::hash(b"")),
    };
    let intact = start <= bytes.len() as f64 && prefix_hash(start as usize) == start_hash;
    need(
        intact,
        "watcher log was truncated or rewritten; use a new log path or a new state after inspection",
    )?;
    let start = start as usize;
    let Some(last) = bytes[start..].iter().rposition(|byte| *byte == b'\n') else {
        return Ok(Vec::new());
    };
    let complete = String::from_utf8_lossy(&bytes[start..=start + last]).into_owned();
    // `.` and `\s` as JavaScript defines them: a dot stops at any line terminator.
    let space = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
    let pattern = Regex::new(&format!(
        r"^EVENT (progress|problem|runner exited|stalled|heartbeat):[{space}]*([^\n\r\x{{2028}}\x{{2029}}]*)\r?\n$"
    ))
    .map_err(|error| error.to_string())?;
    let mut events = Vec::new();
    let mut offset = start;
    for line in complete.split_inclusive('\n') {
        if let Some(found) = pattern.captures(line) {
            let kind = found[1].replacen(' ', "_", 1);
            let should_stop = kind == "problem" || kind == "stalled";
            let id = value::digest(&value::object(vec![
                ("source", Json::string(source)),
                ("offset", value::count(offset)),
                ("line", Json::string(line)),
            ]));
            events.push(value::object(vec![
                ("id", Json::String(id)),
                ("source", Json::string(source)),
                ("offset", value::count(offset)),
                ("kind", Json::String(kind)),
                ("detail", Json::String(js::slice(&found[2], 1000))),
                ("shouldStop", Json::Bool(should_stop)),
            ]));
        }
        offset += line.len();
    }
    let cursor = value::object(vec![
        ("bytes", value::count(offset)),
        ("sha256", Json::String(prefix_hash(offset))),
    ]);
    let mut all = list(state, "events").to_vec();
    all.extend(events.iter().cloned());
    let mut cursors = state
        .get("cursors")
        .cloned()
        .unwrap_or(Json::Object(Vec::new()));
    value::set(&mut cursors, source, cursor);
    if events
        .iter()
        .any(|event| event.get("shouldStop") == Some(&Json::Bool(true)))
    {
        value::set(state, "attention", Json::Bool(true));
    }
    value::set(state, "events", Json::Array(all));
    value::set(state, "cursors", cursors);
    Ok(events)
}

/// The `status` report. Nothing in the state changes.
pub fn status(state: &Json, plan: &Json) -> Json {
    let completed = strings(state, "completedTasks");
    let missing: Vec<String> = strings(plan, "tasks")
        .into_iter()
        .filter(|task| !value::has(&completed, task))
        .collect();
    value::object(vec![
        ("ok", Json::Bool(true)),
        ("planDigest", Json::string(text(plan, "digest"))),
        ("status", state.get("status").cloned().unwrap_or(Json::Null)),
        (
            "attention",
            state.get("attention").cloned().unwrap_or(Json::Null),
        ),
        (
            "completed",
            value::count(list(state, "completedTasks").len()),
        ),
        ("missingCount", value::count(missing.len())),
        (
            "missingTasks",
            value::array_of(missing.into_iter().take(20)),
        ),
        (
            "analysis",
            state.get("analysis").cloned().unwrap_or(Json::Null),
        ),
        ("events", value::count(list(state, "events").len())),
        (
            "next",
            Json::string(
                "Observe live state, then choose an explicit command from the immutable plan. No command was executed.",
            ),
        ),
    ])
}
