//! JSON transport for data-only evaluation and reporting commands.
use anyhow::Result;
use serde_json::Value;
use std::io;

type Operation = fn(Value) -> Result<Value>;

pub(super) fn command(name: &str) -> Option<Operation> {
    Some(match name {
        "eval-spend" => super::eval_spend::run,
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
