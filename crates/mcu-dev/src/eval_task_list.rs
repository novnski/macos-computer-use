//! `eval-task-list`: the evaluation runner's offline task list (`bun eval/runner.ts tasks`) and the
//! OSWorld-port unsupported list it and a run read. Reads files only: no episode, VM, model or
//! network. The catalogue and the selection belong to `eval-catalog` and `eval-selection`.
//!
//!   {"operation":"unsupported","root":ROOT}  -> the `tasks` record of eval/osworld/unsupported.json
//!   {"operation":"tasks","root":ROOT,"base":ABSOLUTE,"suite"?,"exclusions"?,"tasks"?}
//!                                            -> {suite, catalogued, runnable, selected, excluded}
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::{fs, path::Path};

pub(super) fn run(input: Value) -> Result<Value> {
    match input["operation"].as_str() {
        Some("unsupported") => unsupported(root(&input)?),
        Some("tasks") => tasks(&input),
        _ => bail!("eval-task-list needs operation tasks or unsupported"),
    }
}

fn root(input: &Value) -> Result<&Path> {
    input["root"]
        .as_str()
        .map(Path::new)
        .context("eval-task-list needs the runner root")
}

/// Tasks that run through the harness but cannot pass on this image, with the reason. A missing
/// file is an empty list; a present one is returned as written.
fn unsupported(root: &Path) -> Result<Value> {
    let path = root.join("eval/osworld/unsupported.json");
    // `existsSync` follows links, so a dangling link reads as absent.
    if !path.exists() {
        return Ok(json!({}));
    }
    let listed: Value = serde_json::from_slice(&fs::read(&path)?)?;
    Ok(listed.get("tasks").cloned().unwrap_or(Value::Null))
}

/// The family whose tasks a suite runs, as `benchmarkFamily` in eval/lib/runner-commands.ts.
fn family(suite: &str) -> &'static str {
    match suite {
        "osworld-port" => "osworld",
        "macosworld-port" => "macosworld",
        _ => "macarena",
    }
}

/// What a run would select and leave out. Read in the order the runner read it: the catalogue,
/// the exclusions, the unsupported list. Every task comes from the MacArena catalogue.
fn tasks(input: &Value) -> Result<Value> {
    let root = root(input)?;
    let suite = input
        .get("suite")
        .and_then(Value::as_str)
        .unwrap_or("macarena");
    let base = input["base"]
        .as_str()
        .context("eval-task-list needs the catalogue base")?;
    let catalog = super::eval_catalog::run(json!({"operation": "macarena", "base": base}))?;
    let mut exclusions = json!({"operation": "exclusions", "root": root});
    if let Some(path) = input.get("exclusions").and_then(Value::as_str) {
        exclusions["path"] = json!(path);
    }
    let excluded = super::eval_selection::run(exclusions)?["tasks"].clone();
    let mut options = json!({
        "family": family(suite),
        "excluded": excluded,
        "unsupported": unsupported(root)?,
    });
    if let Some(only) = input.get("tasks").and_then(Value::as_str) {
        options["only"] = json!(only.split(',').collect::<Vec<_>>());
    }
    let selection = super::eval_selection::run(
        json!({"operation": "select", "catalog": catalog, "options": options}),
    )?;
    let selected: Vec<Value> = selection["selected"]
        .as_array()
        .context("the selection has no selected tasks")?
        .iter()
        .map(|task| task["id"].clone())
        .collect();
    Ok(json!({
        "suite": suite,
        "catalogued": selection["catalogued"],
        "runnable": selection["runnable"],
        "selected": selected,
        "excluded": selection["skipped"],
    }))
}
