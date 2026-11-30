//! JSON transport for data-only evaluation and reporting commands.
use anyhow::Result;
use serde_json::Value;
use std::io;

type Operation = fn(Value) -> Result<Value>;

pub(super) fn command(name: &str) -> Option<Operation> {
    Some(match name {
        "action-report" => super::action_report::run,
        "capture-report" => super::capture_report::run,
        "eval-catalog" => super::eval_catalog::run,
        "eval-family" => super::eval_runner::run,
        "eval-schema-check" => super::eval_schema_check::run,
        "eval-selection" => super::eval_selection::run,
        "eval-spend" => super::eval_spend::run,
        "eval-task-list" => super::eval_task_list::run,
        "harness-identity" => super::harness_identity::run,
        "perf-gate" => super::perf_gate::run,
        _ => return None,
    })
}

pub(super) fn run(operation: Operation) -> Result<()> {
    let request = serde_json::from_reader(io::stdin().lock())?;
    let response = operation(request)?;
    serde_json::to_writer(io::stdout().lock(), &response)?;
    println!();
    Ok(())
}
