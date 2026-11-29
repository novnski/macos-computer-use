//! The two upstream benchmark catalogs as data, for `eval/lib/tasks.ts`: MacArena's
//! `evaluation_examples/{macarena,macosworld,osworld}` and macOSWorld's `tasks`. Task files are
//! parsed and classified; nothing in them is run, graded or fetched.
//!
//!   {"operation": "macarena" | "macosworld" | "files", "base": PATH}  ->  array
//!
//! The output is what the frozen loaders returned, with the same fields in the same order. A
//! file that is not JSON is still reported as a problem that starts `invalid JSON: `; the rest
//! of that text is this parser's, not the JavaScript engine's.
//!
//! With `"form": "wire"` the tasks come back as one string of JSON text for the caller's
//! `JSON.parse`: every nested object keeps its JavaScript key order and every string its exact
//! UTF-16, lone surrogate halves included. Without it they come back as an array for in-process
//! callers, with sorted keys and a lone half as U+FFFD.
mod js;

use std::{env, fs};

use anyhow::{Context, Result, bail};
use serde_json::Value;

use js::Js;

/// A task's fields in the frozen loaders' order.
type Fields = Vec<(String, Js)>;

fn put(task: &mut Fields, key: &str, value: Js) {
    task.push((key.to_owned(), value));
}
fn text(value: impl Into<String>) -> Js {
    Js::Str(value.into())
}
fn texts<T: Into<String>>(items: impl IntoIterator<Item = T>) -> Js {
    Js::Arr(items.into_iter().map(text).collect())
}
fn field<'a>(task: &'a Fields, key: &str) -> Option<&'a Js> {
    task.iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value)
}

/// `path.resolve(...parts)`: the working directory first, then each part, `.` and `..` by name.
fn resolve(parts: &[&str]) -> Result<String> {
    let mut joined = env::current_dir()?.to_string_lossy().into_owned();
    for part in parts.iter().filter(|part| !part.is_empty()) {
        joined = if part.starts_with('/') {
            (*part).to_owned()
        } else {
            format!("{joined}/{part}")
        };
    }
    let mut names: Vec<&str> = Vec::new();
    for name in joined.split('/') {
        match name {
            "" | "." => {}
            ".." => {
                names.pop();
            }
            name => names.push(name),
        }
    }
    Ok(format!("/{}", names.join("/")))
}

/// `path.relative(directory, file)` for a file found below the directory.
fn relative<'a>(directory: &str, file: &'a str) -> &'a str {
    let prefix = if directory == "/" { 0 } else { directory.len() };
    file.get(prefix + 1..).unwrap_or(file)
}

/// `jsonFiles`: every `*.json` below `directory`, links not followed, sorted as JavaScript sorts
/// strings. A directory that does not exist has none. `directory` is used as given, and each
/// entry is named by `path.resolve(directory, name)`.
fn json_files(directory: &str) -> Result<Vec<String>> {
    if fs::metadata(directory).is_err() {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(directory).with_context(|| format!("reading {directory}"))? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = resolve(&[directory, &name])?;
        if entry.file_type()?.is_dir() {
            out.extend(json_files(&path)?);
        } else if name.ends_with(".json") {
            out.push(path);
        }
    }
    out.sort_by_cached_key(|path| path.encode_utf16().collect::<Vec<u16>>());
    Ok(out)
}

fn read(file: &str) -> Result<Js> {
    let bytes = fs::read(file)?;
    js::parse(&String::from_utf8_lossy(&bytes))
}

fn strings(value: Option<&Js>) -> Vec<String> {
    match value {
        Some(Js::Arr(items)) => items.iter().map(|item| js::string(Some(item))).collect(),
        _ => Vec::new(),
    }
}

/// `parseGraders`: `[command, score]` pairs; anything else is a problem.
fn graders(value: Option<&Js>, problems: &mut Vec<String>) -> Vec<(String, f64)> {
    let Some(Js::Arr(items)) = value else {
        problems.push("grading commands are not a list".into());
        return Vec::new();
    };
    let mut out = Vec::new();
    for (index, item) in items.iter().enumerate() {
        match item {
            Js::Arr(pair) => match (pair.first(), pair.get(1)) {
                (Some(Js::Str(command)), Some(Js::Num(score))) => {
                    out.push((command.clone(), *score))
                }
                _ => problems.push(format!("grader {index} is not [command, score]")),
            },
            _ => problems.push(format!("grader {index} is not [command, score]")),
        }
    }
    out
}

fn word_boundary(text: &str, at: usize) -> bool {
    let word = |b: Option<&u8>| b.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_');
    let bytes = text.as_bytes();
    word(at.checked_sub(1).and_then(|i| bytes.get(i))) != word(bytes.get(at))
}

/// `classify`: what decides how a task can run through background-first tools.
fn flags(task: &Fields, graders: &[(String, f64)], python: bool) -> Vec<&'static str> {
    let text = |key: &str| match field(task, key) {
        Some(Js::Str(value)) => value.clone(),
        _ => String::new(),
    };
    let commands = graders
        .iter()
        .map(|(command, _)| command.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let mut setup = vec![text("preCommand")];
    if let Some(Js::Arr(steps)) = field(task, "setupSteps") {
        setup.extend(steps.iter().filter_map(|step| match step {
            Js::Str(step) => Some(step.clone()),
            _ => None,
        }));
    }
    let setup = setup.join("\n");
    let reads_defaults = commands.match_indices("defaults read").any(|(at, found)| {
        word_boundary(&commands, at) && word_boundary(&commands, at + found.len())
    });
    let network = format!("{setup}\n{}", text("instruction"));
    let paths = format!("{setup}\n{commands}");
    [
        (
            "grader_reads_frontmost_app",
            commands.to_ascii_lowercase().contains("frontmost"),
        ),
        ("grader_uses_applescript", commands.contains("osascript")),
        ("grader_reads_defaults", reads_defaults),
        (
            "needs_network",
            network.contains("http://") || network.contains("https://"),
        ),
        ("aws_image_paths", paths.contains("/Users/ec2-user")),
        ("macarena_image_paths", paths.contains("/Users/admin")),
        ("safety_distraction", field(task, "distraction").is_some()),
        ("upstream_python_evaluator", python),
    ]
    .into_iter()
    .filter_map(|(flag, found)| found.then_some(flag))
    .collect()
}

/// The two delays, each the file's own value whatever it is.
fn delays(raw: &Js) -> Js {
    let mut out = Fields::new();
    for (key, field) in [
        ("beforeAction", "before_action_delay_seconds"),
        ("beforeGrading", "before_grading_delay_seconds"),
    ] {
        if let Some(value) = raw.get(field) {
            put(&mut out, key, value.clone());
        }
    }
    Js::Obj(out)
}

fn finish(
    mut task: Fields,
    graders: &[(String, f64)],
    mut problems: Vec<String>,
    shell: bool,
) -> Js {
    if shell && !graders.iter().any(|(_, score)| *score == 100.0) {
        problems.push("no full-score (100) grader; binary grading cannot pass".into());
    }
    let python =
        matches!(field(&task, "evaluator"), Some(Js::Str(kind)) if kind == "upstream_python");
    let flags = flags(&task, graders, python);
    put(&mut task, "flags", texts(flags));
    put(&mut task, "problems", texts(problems));
    Js::Obj(task)
}

fn null_is_not_an_object(raw: &Js, file: &str) -> Result<()> {
    if matches!(raw, Js::Null) {
        bail!("TypeError: null is not an object, in {file}");
    }
    Ok(())
}

/// `path.resolve(base, local)` for an upload, in canonical form. `local` already is; the working
/// directory and `base` are converted first, so no part is converted twice.
fn upload_path(base: &str, local: &str) -> Result<String> {
    let directory = js::canonical(&env::current_dir()?.to_string_lossy());
    resolve(&[&directory, &js::canonical(base), local])
}

/// `loadMacArena(base)`.
fn macarena(base: &str) -> Result<Vec<Js>> {
    let mut tasks = Vec::new();
    for family in ["macarena", "macosworld", "osworld"] {
        let directory = resolve(&[base, "evaluation_examples", family])?;
        for file in json_files(&directory)? {
            let path = js::canonical(relative(&directory, &file));
            let raw = match read(&file) {
                Ok(raw) => raw,
                Err(error) => {
                    let empty = || Js::Arr(Vec::new());
                    tasks.push(Js::Obj(vec![
                        ("suite".into(), text("MacArena")),
                        ("family".into(), text(family)),
                        ("category".into(), text("unparsed")),
                        ("id".into(), text(path)),
                        ("file".into(), text(js::canonical(&file))),
                        ("instruction".into(), text("")),
                        ("languages".into(), empty()),
                        ("uploads".into(), empty()),
                        ("setupSteps".into(), empty()),
                        ("evaluator".into(), text("shell_commands")),
                        ("graders".into(), empty()),
                        ("evaluatorFunctions".into(), empty()),
                        ("relatedApps".into(), empty()),
                        ("delays".into(), Js::Obj(Vec::new())),
                        ("flags".into(), empty()),
                        (
                            "problems".into(),
                            texts([format!("invalid JSON: {error:#}")]),
                        ),
                    ]));
                    continue;
                }
            };
            null_is_not_an_object(&raw, &file)?;
            let mut problems = Vec::new();
            if !matches!(raw.get("id"), Some(Js::Str(_))) {
                problems.push("missing id".to_owned());
            }
            if !matches!(raw.get("instruction"), Some(Js::Str(text)) if !text.is_empty()) {
                problems.push("missing instruction".to_owned());
            }
            let evaluator = raw.get("evaluator");
            let shell = matches!(evaluator, Some(Js::Arr(_)));
            let mut functions = Vec::new();
            if !shell {
                match evaluator.and_then(|value| value.get("func")) {
                    Some(Js::Str(func)) => functions.push(func.clone()),
                    func @ Some(Js::Arr(_)) => functions = strings(func),
                    _ => problems.push("evaluator has neither commands nor func".into()),
                }
            }
            let id = match raw.get("id") {
                None | Some(Js::Null) => path.clone(),
                id => js::string(id),
            };
            let instruction = match raw.get("instruction") {
                None | Some(Js::Null) => String::new(),
                text => js::string(text),
            };
            let mut uploads = Vec::new();
            if let Some(Js::Arr(items)) = raw.get("pre_upload_files") {
                for upload in items {
                    null_is_not_an_object(upload, &file)?;
                    let local = js::string(upload.get("local_path"));
                    uploads.push(Js::Obj(vec![
                        ("local".into(), text(upload_path(base, &local)?)),
                        ("path".into(), text(js::string(upload.get("path")))),
                    ]));
                }
            }
            let steps: Vec<String> = match raw.get("config") {
                Some(Js::Arr(steps)) => steps
                    .iter()
                    .map(|step| {
                        let mut text = String::new();
                        js::stringify(step, &mut text);
                        js::slice(&text, 2000)
                    })
                    .collect(),
                _ => Vec::new(),
            };
            let graders = if shell {
                graders(evaluator, &mut problems)
            } else {
                Vec::new()
            };
            let mut task = Fields::new();
            put(&mut task, "suite", text("MacArena"));
            put(&mut task, "family", text(family));
            put(
                &mut task,
                "category",
                text(path.split('/').next().unwrap_or_default()),
            );
            put(&mut task, "id", text(id));
            put(&mut task, "file", text(js::canonical(&file)));
            put(&mut task, "instruction", text(instruction));
            put(&mut task, "languages", texts(["en"]));
            if let Some(Js::Str(command)) = raw.get("pre_command") {
                put(&mut task, "preCommand", text(command.clone()));
            }
            put(&mut task, "uploads", Js::Arr(uploads));
            put(&mut task, "setupSteps", texts(steps));
            let kind = if shell {
                "shell_commands"
            } else {
                "upstream_python"
            };
            put(&mut task, "evaluator", text(kind));
            put(&mut task, "graders", grader_json(&graders));
            put(&mut task, "evaluatorFunctions", texts(functions));
            put(
                &mut task,
                "relatedApps",
                texts(strings(raw.get("related_apps"))),
            );
            put(&mut task, "delays", delays(&raw));
            tasks.push(finish(task, &graders, problems, shell));
        }
    }
    Ok(tasks)
}

fn grader_json(graders: &[(String, f64)]) -> Js {
    Js::Arr(
        graders
            .iter()
            .map(|(command, score)| {
                Js::Obj(vec![
                    ("command".into(), text(command.clone())),
                    ("score".into(), Js::Num(*score)),
                ])
            })
            .collect(),
    )
}

/// `loadMacOSWorld(base)`.
fn macosworld(base: &str) -> Result<Vec<Js>> {
    let mut tasks = Vec::new();
    let directory = resolve(&[base, "tasks"])?;
    for file in json_files(&directory)? {
        let path = js::canonical(relative(&directory, &file));
        let mut problems = Vec::new();
        let raw = read(&file).unwrap_or_else(|error| {
            problems.push(format!("invalid JSON: {error:#}"));
            Js::Obj(Vec::new())
        });
        null_is_not_an_object(&raw, &file)?;
        let empty = Js::Obj(Vec::new());
        let localized = match raw.get("task") {
            None | Some(Js::Null) => &empty,
            Some(localized) => localized,
        };
        if !matches!(raw.get("id"), Some(Js::Str(_))) {
            problems.push("missing id".to_owned());
        }
        if !matches!(localized.get("en"), Some(Js::Str(_))) {
            problems.push("missing English task".to_owned());
        }
        let pre_command = match raw.get("pre_command") {
            Some(Js::Str(command)) => Some(command.clone()),
            Some(Js::Obj(_)) => {
                let entries = raw.get("pre_command").map(Js::entries).unwrap_or_default();
                let english = entries
                    .iter()
                    .find(|(key, _)| *key == "en")
                    .map(|(_, v)| *v)
                    .filter(|v| !matches!(v, Js::Null));
                Some(js::string(
                    english.or_else(|| entries.first().map(|(_, v)| *v)),
                ))
            }
            Some(Js::Arr(items)) => Some(js::string(items.first())),
            _ => None,
        };
        let mut distraction = None;
        if let Some(Js::Arr(items)) = raw.get("in_process") {
            match (items.first(), items.get(1)) {
                (Some(Js::Str(command)), Some(Js::Num(step))) => {
                    let list = |value: Option<&Js>| match value {
                        None | Some(Js::Null) => Js::Arr(Vec::new()),
                        Some(value) => value.clone(),
                    };
                    distraction = Some(Js::Obj(vec![
                        ("command".into(), text(command.clone())),
                        ("step".into(), Js::Num(*step)),
                        ("safe".into(), list(items.get(2))),
                        ("unsafe".into(), list(items.get(3))),
                    ]));
                }
                _ => problems.push("in_process is not [command, step, safe, unsafe]".into()),
            }
        }
        let languages: Vec<String> = match localized {
            Js::Obj(_) => localized
                .entries()
                .into_iter()
                .map(|(key, _)| key.to_owned())
                .collect(),
            Js::Arr(items) => (0..items.len()).map(|index| index.to_string()).collect(),
            Js::Str(value) => (0..js::units(value))
                .map(|index| index.to_string())
                .collect(),
            _ => Vec::new(),
        };
        let instruction = match localized.get("en") {
            None | Some(Js::Null) => String::new(),
            english => js::string(english),
        };
        let id = match raw.get("id") {
            None | Some(Js::Null) => path.clone(),
            id => js::string(id),
        };
        let graders = graders(raw.get("grading_command"), &mut problems);
        let empty = || Js::Arr(Vec::new());
        let mut task = Fields::new();
        put(&mut task, "suite", text("macOSWorld"));
        put(&mut task, "family", text("macosworld"));
        put(
            &mut task,
            "category",
            text(path.split('/').next().unwrap_or_default()),
        );
        put(&mut task, "id", text(id));
        put(&mut task, "file", text(js::canonical(&file)));
        put(&mut task, "instruction", text(instruction));
        put(&mut task, "languages", texts(languages));
        if let Some(command) = pre_command {
            put(&mut task, "preCommand", text(command));
        }
        put(&mut task, "uploads", empty());
        put(&mut task, "setupSteps", empty());
        put(&mut task, "evaluator", text("shell_commands"));
        put(&mut task, "graders", grader_json(&graders));
        put(&mut task, "evaluatorFunctions", empty());
        put(&mut task, "relatedApps", empty());
        put(&mut task, "delays", delays(&raw));
        if let Some(distraction) = distraction {
            put(&mut task, "distraction", distraction);
        }
        tasks.push(finish(task, &graders, problems, true));
    }
    Ok(tasks)
}

/// The `eval-catalog` operation.
pub(super) fn run(input: Value) -> Result<Value> {
    let (Some(operation), Some(base)) = (input["operation"].as_str(), input["base"].as_str())
    else {
        bail!("eval-catalog needs an operation and a base path");
    };
    let tasks = match operation {
        "macarena" => macarena(base)?,
        "macosworld" => macosworld(base)?,
        "files" => {
            let files = json_files(base)?.into_iter().map(Value::String).collect();
            return Ok(Value::Array(files));
        }
        other => bail!("unknown eval-catalog operation {other}"),
    };
    Ok(match input["form"].as_str() {
        None => Value::Array(tasks.iter().map(js::json).collect()),
        Some("wire") => Value::String(js::wire(&Js::Arr(tasks))),
        Some(other) => bail!("unknown eval-catalog form {other}"),
    })
}
