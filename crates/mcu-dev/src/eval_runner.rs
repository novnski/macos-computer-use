//! `bun eval/runner.ts tasks` and `bun eval/runner.ts spend`, answered byte for byte.
//!
//!   mcu-dev eval-runner ROOT tasks|spend [runner arguments...]   (prints, sets the exit code)
//!   eval-family: {"operation":"family","suite":S}                (JSON operator, `run`)
//!
//! The arguments are read as the runner's `flag()` read them: the first `--name` wins, the value
//! is whatever follows it, a missing value is undefined, and anything else is ignored. The task
//! list and the ledger come from the landed backends (`eval_task_list`, `eval_spend`); this module
//! only reads the arguments, applies the defaults and prints the JSON exactly as
//! `JSON.stringify(value, null, 2)` printed it in eval/lib/runner-commands.ts.
//!
//! Failure inventory: key order, two-space layout, number text, string escapes, keys that were
//! undefined, integer-like keys printed first, an argument read differently, a default lost, the
//! ledger path policy or no-overwrite weakened, an exit code changed, another family for a suite.
use anyhow::{Context, Result, bail};
use indexmap::IndexMap;
use serde_json::{Value, json, value::RawValue};
use std::{
    env,
    fmt::Write as _,
    path::{Component, Path, PathBuf},
};

const PRODUCTION_LEDGER: &str = "/Volumes/iulianT7/mcu-vm/benchmark-spend-ledger.json";

/// `benchmarkFamily`.
fn family(suite: &str) -> &'static str {
    match suite {
        "osworld-port" => "osworld",
        "macosworld-port" => "macosworld",
        _ => "macarena",
    }
}

/// The JSON operator: the family whose tasks a suite runs.
pub(super) fn run(input: Value) -> Result<Value> {
    match input["operation"].as_str() {
        Some("family") => Ok(json!(family(
            input["suite"].as_str().context("family needs a suite")?
        ))),
        _ => bail!("eval-family needs operation family"),
    }
}

/// A JSON value in JavaScript's object order.
enum Js {
    Null,
    Bool(bool),
    Number(f64),
    Text(String),
    List(Vec<Js>),
    Object(Vec<(String, Js)>),
}

/// A canonical array index, which JavaScript orders before every other key.
fn index_key(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|n| *n != u32::MAX && n.to_string() == key)
}

/// `JSON.parse`: a repeated key keeps its first place and its last value; index keys go first.
fn parse(raw: &str) -> Result<Js> {
    Ok(match raw.as_bytes().first() {
        Some(b'{') => {
            let map: IndexMap<String, Box<RawValue>> = serde_json::from_str(raw)?;
            let mut keyed = Vec::with_capacity(map.len());
            for (key, value) in map {
                keyed.push((key, parse(value.get())?));
            }
            let mut indexed: Vec<_> = keyed.iter().filter_map(|(k, _)| index_key(k)).collect();
            indexed.sort_unstable();
            let mut ordered = Vec::with_capacity(keyed.len());
            for index in indexed {
                let at = keyed
                    .iter()
                    .position(|(k, _)| index_key(k) == Some(index))
                    .context("index key")?;
                ordered.push(keyed.remove(at));
            }
            ordered.extend(keyed);
            Js::Object(ordered)
        }
        Some(b'[') => {
            let items: Vec<Box<RawValue>> = serde_json::from_str(raw)?;
            Js::List(
                items
                    .iter()
                    .map(|item| parse(item.get()))
                    .collect::<Result<_>>()?,
            )
        }
        _ => from_value(&serde_json::from_str(raw)?),
    })
}

/// A scalar or a driver reply. Driver replies have no order to keep: callers build objects.
fn from_value(value: &Value) -> Js {
    match value {
        Value::Null => Js::Null,
        Value::Bool(flag) => Js::Bool(*flag),
        Value::Number(number) => Js::Number(number.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => Js::Text(text.clone()),
        Value::Array(items) => Js::List(items.iter().map(from_value).collect()),
        Value::Object(map) => Js::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), from_value(v)))
                .collect(),
        ),
    }
}

/// `JSON.stringify` of a string.
fn quote(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// `JSON.stringify(value, null, 2)` at this depth.
fn write(value: &Js, depth: usize, out: &mut String) {
    let pad = |depth: usize, out: &mut String| out.extend(std::iter::repeat_n("  ", depth));
    match value {
        Js::Null => out.push_str("null"),
        Js::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        // A finite number as JavaScript writes it; NaN and Infinity become null.
        Js::Number(n) if n.is_finite() => out.push_str(&crate::eval_report::js_number_text(*n)),
        Js::Number(_) => out.push_str("null"),
        Js::Text(text) => quote(text, out),
        Js::List(items) if items.is_empty() => out.push_str("[]"),
        Js::List(items) => {
            out.push_str("[\n");
            for (i, item) in items.iter().enumerate() {
                pad(depth + 1, out);
                write(item, depth + 1, out);
                out.push_str(if i + 1 < items.len() { ",\n" } else { "\n" });
            }
            pad(depth, out);
            out.push(']');
        }
        Js::Object(entries) if entries.is_empty() => out.push_str("{}"),
        Js::Object(entries) => {
            out.push_str("{\n");
            for (i, (key, item)) in entries.iter().enumerate() {
                pad(depth + 1, out);
                quote(key, out);
                out.push_str(": ");
                write(item, depth + 1, out);
                out.push_str(if i + 1 < entries.len() { ",\n" } else { "\n" });
            }
            pad(depth, out);
            out.push('}');
        }
    }
}

fn print(value: &Js) {
    let mut out = String::new();
    write(value, 0, &mut out);
    println!("{out}");
}

/// The runner's `flag(name)`: the element after the first `--name`, if any.
fn flag<'a>(argv: &'a [String], name: &str) -> Option<&'a str> {
    let at = argv.iter().position(|arg| arg == &format!("--{name}"))?;
    argv.get(at + 1).map(String::as_str)
}

/// `path.resolve(base, path)`: joined and normalized lexically.
fn resolve(base: &Path, path: &str) -> PathBuf {
    let mut resolved = PathBuf::new();
    for part in base.join(path).components() {
        match part {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            other => resolved.push(other),
        }
    }
    resolved
}

fn text(value: &Value) -> Js {
    from_value(value)
}

/// `tasksCommand`.
fn tasks(root: &Path, argv: &[String]) -> Result<i32> {
    let cwd = env::current_dir()?;
    let base = match flag(argv, "base") {
        Some(base) => resolve(&cwd, base),
        None => resolve(root, "eval/vendor/MacArena"),
    };
    let listed = super::eval_task_list::run(json!({
        "operation": "tasks",
        "root": root,
        "suite": flag(argv, "suite"),
        "base": base,
        "exclusions": flag(argv, "exclusions"),
        "tasks": flag(argv, "tasks"),
    }))?;
    let excluded = listed["excluded"]
        .as_array()
        .context("the task list has no excluded array")?
        .iter()
        .map(|entry| {
            // An undefined field is left out, as JSON.stringify leaves it out.
            Js::Object(
                ["id", "family", "source", "reason", "decision", "restore"]
                    .iter()
                    .filter_map(|key| {
                        entry
                            .get(*key)
                            .map(|value| ((*key).to_owned(), text(value)))
                    })
                    .collect(),
            )
        })
        .collect();
    print(&Js::Object(vec![
        ("suite".into(), text(&listed["suite"])),
        ("catalogued".into(), text(&listed["catalogued"])),
        ("runnable".into(), text(&listed["runnable"])),
        ("selected".into(), text(&listed["selected"])),
        ("excluded".into(), Js::List(excluded)),
    ]));
    Ok(0)
}

/// `benchmarkLedgerPath`.
fn ledger_path() -> Result<String> {
    match env::var("MACOS_COMPUTER_USE_BENCHMARK_LEDGER") {
        Ok(path) if !path.is_empty() => {
            if env::var("MACOS_COMPUTER_USE_E2E_VM").as_deref() != Ok("1") {
                bail!("The benchmark ledger path can only change in a test VM");
            }
            Ok(path)
        }
        _ => Ok(PRODUCTION_LEDGER.to_owned()),
    }
}

/// `spendCommand`.
fn spend(argv: &[String]) -> Result<i32> {
    let path = ledger_path()?;
    let cwd = env::current_dir()?;
    let status = super::eval_spend::run(json!({
        "ledger": path,
        "cwd": cwd,
        "file": resolve(&cwd, &path),
        "init": argv.iter().any(|arg| arg == "--init"),
        "amount": flag(argv, "reconciled-usd"),
        "note": flag(argv, "note"),
    }))?;
    let runs = parse(
        status["runs"]
            .as_str()
            .context("the ledger reply has no runs text")?,
    )?;
    let unresolved = status["unresolved"].as_array().map_or(0, Vec::len);
    print(&Js::Object(vec![
        ("ledger".into(), Js::Text(path)),
        ("capUsd".into(), text(&status["capUsd"])),
        (
            "reconciledPriorUsd".into(),
            text(&status["reconciledPriorUsd"]),
        ),
        ("spentUsd".into(), text(&status["spentUsd"])),
        ("remainingUsd".into(), text(&status["remainingUsd"])),
        ("unresolved".into(), text(&status["unresolved"])),
        ("runs".into(), runs),
    ]));
    Ok(i32::from(unresolved > 0))
}

/// `mcu-dev eval-runner ROOT tasks|spend ...`: prints like the runner and returns its exit code.
pub(super) fn cli(args: &[String]) -> i32 {
    let outcome = match args {
        [root, argv @ ..] if argv.first().is_some_and(|c| c == "tasks") => {
            tasks(Path::new(root), argv)
        }
        [_, argv @ ..] if argv.first().is_some_and(|c| c == "spend") => spend(argv),
        _ => Err(anyhow::anyhow!(
            "usage: mcu-dev eval-runner ROOT tasks|spend [arguments]"
        )),
    };
    match outcome {
        Ok(code) => code,
        Err(error) => {
            eprintln!("error: {error:#}");
            1
        }
    }
}
