//! `eval-selection`: the benchmark task selection and the image exclusion list of
//! `eval/lib/tasks.ts`, behind `selectTasks` and `excludedTasks`. Task files are data: only
//! `id`, `family`, `evaluator` and `problems` are read, and nothing is executed.
//!
//! Object keys come back sorted (this workspace's JSON values keep no order), so every result
//! also carries what the TypeScript bridge needs to give its callers the objects they had:
//! the verbatim text of the exclusion record, and catalog indices for the selection.

use anyhow::{Context, Result, bail};
use indexmap::IndexMap;
use serde_json::{Value, json, value::RawValue};
use std::{fs, io::ErrorKind, path::PathBuf};

type Raw = IndexMap<String, Box<RawValue>>;

/// Runs one operation: `{"operation":"exclusions","root",["path"]}` or
/// `{"operation":"select","catalog",[...],"options":{...}}`.
pub(super) fn run(input: Value) -> Result<Value> {
    match input.get("operation").and_then(Value::as_str) {
        Some("exclusions") => exclusions(&input),
        Some("select") => select(&input),
        other => bail!(
            "unknown eval-selection operation {}",
            other.unwrap_or("(none)")
        ),
    }
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// A value as a template literal prints it.
fn text(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                item => text(Some(item)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => other.to_string(),
    }
}

/// Whether `key` is an array index, which JavaScript lists before every other own key.
fn index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

/// Own keys in the order `Object.entries` gives them.
fn js_order<T>(entries: Vec<(String, T)>) -> Vec<(String, T)> {
    let (mut numbered, named): (Vec<_>, Vec<_>) = entries
        .into_iter()
        .partition(|(key, _)| index(key).is_some());
    numbered.sort_by_key(|(key, _)| index(key));
    numbered.extend(named);
    numbered
}

fn exclusions(input: &Value) -> Result<Value> {
    let path = match input.get("path").and_then(Value::as_str) {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(input["root"].as_str().context("exclusions needs root")?)
            .join("eval/excluded-tasks.json"),
    };
    let shown = path.display();
    let source = fs::read_to_string(&path).map_err(|error| match error.kind() {
        ErrorKind::NotFound => anyhow::anyhow!("ENOENT: no such file or directory, open '{shown}'"),
        ErrorKind::PermissionDenied => anyhow::anyhow!("EACCES: permission denied, open '{shown}'"),
        ErrorKind::IsADirectory => {
            anyhow::anyhow!("EISDIR: illegal operation on a directory, read")
        }
        _ => anyhow::anyhow!("{error}, open '{shown}'"),
    })?;
    let document: Value =
        serde_json::from_str(&source).map_err(|e| anyhow::anyhow!("JSON Parse error: {e}"))?;
    let listed = match document {
        Value::Null => bail!("null is not an object (evaluating 'listed.tasks')"),
        Value::Object(_) => serde_json::from_str::<Raw>(&source)?,
        _ => Raw::new(),
    };
    let Some(tasks) = listed.get("tasks") else {
        bail!("Object.entries requires that input parameter not be null or undefined")
    };
    let value: Value = serde_json::from_str(tasks.get())?;
    let entries: Vec<(String, Value)> = match &value {
        Value::Null => {
            bail!("Object.entries requires that input parameter not be null or undefined")
        }
        Value::Object(_) => js_order(
            serde_json::from_str::<Raw>(tasks.get())?
                .into_iter()
                .map(|(id, raw)| Ok((id, serde_json::from_str(raw.get())?)))
                .collect::<Result<_>>()?,
        ),
        Value::Array(items) => items
            .iter()
            .cloned()
            .enumerate()
            .map(|(i, v)| (i.to_string(), v))
            .collect(),
        Value::String(s) => s
            .chars()
            .enumerate()
            .map(|(i, c)| (i.to_string(), Value::String(c.into())))
            .collect(),
        _ => Vec::new(),
    };
    for (id, entry) in &entries {
        if entry.is_null() {
            bail!("null is not an object (evaluating 'entry.family')");
        }
        if !["family", "reason", "restore"]
            .iter()
            .all(|key| truthy(entry.get(key)))
        {
            bail!("Invalid exclusion {id}: family, reason, restore");
        }
    }
    Ok(json!({"tasks": value, "tasksJson": tasks.get()}))
}

/// `excluded` or `unsupported` as `[id, value]` pairs in their own-key order: the bridge sends
/// pairs, a Rust caller may send an object.
fn pairs(value: Option<&Value>) -> Result<Vec<(String, Value)>> {
    Ok(match value {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Object(map)) => {
            js_order(map.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        }
        Some(Value::Array(items)) => items
            .iter()
            .map(|pair| match pair.as_array().map(Vec::as_slice) {
                Some([Value::String(id), value]) => Ok((id.clone(), value.clone())),
                _ => bail!("eval-selection pairs must be [id, value]"),
            })
            .collect::<Result<_>>()?,
        Some(_) => bail!("eval-selection excluded and unsupported must be objects or pairs"),
    })
}

/// `Array.prototype.slice(0, limit).length` for `count` items.
fn kept(count: usize, limit: Option<&Value>) -> usize {
    let limit = match limit {
        None | Some(Value::Null) => return count,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => match s.as_str() {
            "Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            s => s.trim().parse().unwrap_or(f64::NAN),
        },
        Some(_) => f64::NAN,
    };
    let end = if limit.is_nan() { 0.0 } else { limit.trunc() };
    let count_f = count as f64;
    if end < 0.0 {
        (count_f + end).max(0.0) as usize
    } else {
        end.min(count_f) as usize
    }
}

fn select(input: &Value) -> Result<Value> {
    let catalog = input["catalog"]
        .as_array()
        .context("select needs a catalog array")?;
    let options = &input["options"];
    let family = options["family"]
        .as_str()
        .context("select needs options.family")?;
    let excluded = pairs(options.get("excluded"))?;
    let unsupported = pairs(options.get("unsupported"))?;
    let only: Option<Vec<Value>> = match options.get("only") {
        None | Some(Value::Null) => None,
        Some(Value::Array(ids)) => Some(ids.clone()),
        Some(_) => bail!("select options.only must be an array"),
    };
    let evaluator = if family == "osworld" {
        "upstream_python"
    } else {
        "shell_commands"
    };
    let eligible: Vec<usize> = (0..catalog.len())
        .filter(|&i| {
            let task = &catalog[i];
            task["family"].as_str() == Some(family)
                && task["evaluator"].as_str() == Some(evaluator)
                && match &task["problems"] {
                    Value::Array(problems) => problems.is_empty(),
                    Value::Number(n) => n.as_f64() == Some(0.0),
                    _ => false,
                }
        })
        .collect();
    let id = |i: usize| catalog[i]["id"].as_str().unwrap_or_default().to_string();
    for (key, entry) in &excluded {
        if entry.is_null() {
            bail!("null is not an object (evaluating 'entry.family')");
        }
        if entry.get("family").and_then(Value::as_str) == Some(family)
            && !eligible.iter().any(|&i| id(i) == *key)
        {
            bail!(
                "Exclusion {key} matches no {family} task; the catalog changed, so fix eval/excluded-tasks.json before spending"
            );
        }
    }
    let excluded: IndexMap<_, _> = excluded.into_iter().collect();
    let unsupported: IndexMap<_, _> = unsupported.into_iter().collect();
    let mut skipped = Vec::new();
    let mut order = Vec::new();
    for &i in &eligible {
        let task = id(i);
        if let Some(entry) = excluded.get(&task).filter(|entry| truthy(Some(entry))) {
            let mut skip = json!({"id": task, "family": family, "source": "image-exclusion"});
            for key in ["reason", "decision", "restore"] {
                if let Some(value) = entry.get(key) {
                    skip[key] = value.clone();
                }
            }
            skipped.push(skip);
            order.push(json!({"index": i, "source": "image-exclusion"}));
        } else if let Some(reason) = unsupported.get(&task) {
            skipped.push(json!({"id": task, "family": family, "source": "unsupported-grader", "reason": reason}));
            order.push(json!({"index": i, "source": "unsupported-grader"}));
        }
    }
    let dropped = |task: &str| {
        skipped
            .iter()
            .find(|skip| skip["id"].as_str() == Some(task))
    };
    for wanted in only.iter().flatten() {
        if let Some(skip) = wanted.as_str().and_then(dropped) {
            bail!(
                "Task {} is excluded: {}",
                text(Some(wanted)),
                text(skip.get("reason"))
            );
        }
    }
    let runnable: Vec<usize> = eligible
        .iter()
        .copied()
        .filter(|&i| dropped(&id(i)).is_none())
        .collect();
    let chosen: Vec<usize> = runnable
        .iter()
        .copied()
        .filter(|&i| {
            only.as_ref()
                .is_none_or(|ids| ids.iter().any(|w| w.as_str() == Some(&id(i))))
        })
        .collect();
    let chosen = &chosen[..kept(chosen.len(), options.get("limit"))];
    Ok(json!({
        "catalogued": eligible.len(),
        "runnable": runnable.len(),
        "selected": chosen.iter().map(|&i| catalog[i].clone()).collect::<Vec<_>>(),
        "skipped": skipped,
        "order": {"selected": chosen, "skipped": order},
    }))
}
