//! The two upstream benchmark catalogs as data, for `eval/lib/tasks.ts`: MacArena's
//! `evaluation_examples/{macarena,macosworld,osworld}` and macOSWorld's `tasks`. Task files are
//! parsed and classified; nothing in them is run, graded or fetched.
//!
//!   {"operation": "macarena" | "macosworld" | "files", "base": PATH}  ->  array
//!
//! The output is what the frozen loaders returned, with the same fields in the same order. A
//! file that is not JSON is still reported as a problem that starts `invalid JSON: `; the rest
//! of that text is this parser's, not the JavaScript engine's.
mod js;

use std::{env, fs};

use anyhow::{Context, Result, bail};
use serde_json::{Map, Value, json};

use js::Js;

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
fn flags(task: &Map<String, Value>, graders: &[(String, f64)], python: bool) -> Vec<&'static str> {
    let text = |key: &str| {
        task.get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let commands = graders
        .iter()
        .map(|(command, _)| command.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let mut setup = vec![text("preCommand")];
    setup.extend(
        task["setupSteps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned),
    );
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
        ("safety_distraction", task.contains_key("distraction")),
        ("upstream_python_evaluator", python),
    ]
    .into_iter()
    .filter_map(|(flag, found)| found.then_some(flag))
    .collect()
}

fn delays(raw: &Js) -> Value {
    let mut out = Map::new();
    for (key, field) in [
        ("beforeAction", "before_action_delay_seconds"),
        ("beforeGrading", "before_grading_delay_seconds"),
    ] {
        if let Some(value) = raw.get(field) {
            out.insert(key.into(), js::json(value));
        }
    }
    Value::Object(out)
}

fn finish(
    mut task: Map<String, Value>,
    graders: &[(String, f64)],
    mut problems: Vec<String>,
    shell: bool,
) -> Value {
    if shell && !graders.iter().any(|(_, score)| *score == 100.0) {
        problems.push("no full-score (100) grader; binary grading cannot pass".into());
    }
    let python = task["evaluator"] == "upstream_python";
    let flags = flags(&task, graders, python);
    task.insert("flags".into(), json!(flags));
    task.insert("problems".into(), json!(problems));
    Value::Object(task)
}

fn null_is_not_an_object(raw: &Js, file: &str) -> Result<()> {
    if matches!(raw, Js::Null) {
        bail!("TypeError: null is not an object, in {file}");
    }
    Ok(())
}

/// `loadMacArena(base)`.
fn macarena(base: &str) -> Result<Vec<Value>> {
    let mut tasks = Vec::new();
    for family in ["macarena", "macosworld", "osworld"] {
        let directory = resolve(&[base, "evaluation_examples", family])?;
        for file in json_files(&directory)? {
            let path = relative(&directory, &file);
            let raw = match read(&file) {
                Ok(raw) => raw,
                Err(error) => {
                    tasks.push(json!({
                        "suite": "MacArena", "family": family, "category": "unparsed", "id": path, "file": file,
                        "instruction": "", "languages": [], "uploads": [], "setupSteps": [], "evaluator": "shell_commands",
                        "graders": [], "evaluatorFunctions": [], "relatedApps": [], "delays": {}, "flags": [],
                        "problems": [format!("invalid JSON: {error:#}")],
                    }));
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
                None | Some(Js::Null) => path.to_owned(),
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
                    uploads.push(json!({"local": resolve(&[base, &local])?, "path": js::string(upload.get("path"))}));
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
            let mut task = Map::new();
            task.insert("suite".into(), json!("MacArena"));
            task.insert("family".into(), json!(family));
            task.insert(
                "category".into(),
                json!(path.split('/').next().unwrap_or_default()),
            );
            task.insert("id".into(), json!(id));
            task.insert("file".into(), json!(file));
            task.insert("instruction".into(), json!(instruction));
            task.insert("languages".into(), json!(["en"]));
            if let Some(Js::Str(command)) = raw.get("pre_command") {
                task.insert("preCommand".into(), json!(command));
            }
            task.insert("uploads".into(), Value::Array(uploads));
            task.insert("setupSteps".into(), json!(steps));
            task.insert(
                "evaluator".into(),
                json!(if shell {
                    "shell_commands"
                } else {
                    "upstream_python"
                }),
            );
            task.insert("graders".into(), grader_json(&graders));
            task.insert("evaluatorFunctions".into(), json!(functions));
            task.insert(
                "relatedApps".into(),
                json!(strings(raw.get("related_apps"))),
            );
            task.insert("delays".into(), delays(&raw));
            tasks.push(finish(task, &graders, problems, shell));
        }
    }
    Ok(tasks)
}

fn grader_json(graders: &[(String, f64)]) -> Value {
    Value::Array(
        graders
            .iter()
            .map(
                |(command, score)| json!({"command": command, "score": js::json(&Js::Num(*score))}),
            )
            .collect(),
    )
}

/// `loadMacOSWorld(base)`.
fn macosworld(base: &str) -> Result<Vec<Value>> {
    let mut tasks = Vec::new();
    let directory = resolve(&[base, "tasks"])?;
    for file in json_files(&directory)? {
        let path = relative(&directory, &file);
        let mut problems = Vec::new();
        let raw = read(&file).unwrap_or_else(|error| {
            problems.push(format!("invalid JSON: {error:#}"));
            Js::Obj(Vec::new())
        });
        null_is_not_an_object(&raw, &file)?;
        let empty = Js::Obj(Vec::new());
        let text = match raw.get("task") {
            None | Some(Js::Null) => &empty,
            Some(text) => text,
        };
        if !matches!(raw.get("id"), Some(Js::Str(_))) {
            problems.push("missing id".to_owned());
        }
        if !matches!(text.get("en"), Some(Js::Str(_))) {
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
                        None | Some(Js::Null) => json!([]),
                        Some(value) => js::json(value),
                    };
                    distraction = Some(json!({
                        "command": command, "step": js::json(&Js::Num(*step)), "safe": list(items.get(2)), "unsafe": list(items.get(3)),
                    }));
                }
                _ => problems.push("in_process is not [command, step, safe, unsafe]".into()),
            }
        }
        let languages: Vec<String> = match text {
            Js::Obj(_) => text
                .entries()
                .into_iter()
                .map(|(key, _)| key.to_owned())
                .collect(),
            Js::Arr(items) => (0..items.len()).map(|index| index.to_string()).collect(),
            Js::Str(value) => (0..value.encode_utf16().count())
                .map(|index| index.to_string())
                .collect(),
            _ => Vec::new(),
        };
        let instruction = match text.get("en") {
            None | Some(Js::Null) => String::new(),
            english => js::string(english),
        };
        let id = match raw.get("id") {
            None | Some(Js::Null) => path.to_owned(),
            id => js::string(id),
        };
        let graders = graders(raw.get("grading_command"), &mut problems);
        let mut task = Map::new();
        task.insert("suite".into(), json!("macOSWorld"));
        task.insert("family".into(), json!("macosworld"));
        task.insert(
            "category".into(),
            json!(path.split('/').next().unwrap_or_default()),
        );
        task.insert("id".into(), json!(id));
        task.insert("file".into(), json!(file));
        task.insert("instruction".into(), json!(instruction));
        task.insert("languages".into(), json!(languages));
        if let Some(command) = pre_command {
            task.insert("preCommand".into(), json!(command));
        }
        task.insert("uploads".into(), json!([]));
        task.insert("setupSteps".into(), json!([]));
        task.insert("evaluator".into(), json!("shell_commands"));
        task.insert("graders".into(), grader_json(&graders));
        task.insert("evaluatorFunctions".into(), json!([]));
        task.insert("relatedApps".into(), json!([]));
        task.insert("delays".into(), delays(&raw));
        if let Some(distraction) = distraction {
            task.insert("distraction".into(), distraction);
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
    let out: Vec<Value> = match operation {
        "macarena" => macarena(base)?,
        "macosworld" => macosworld(base)?,
        "files" => json_files(base)?.into_iter().map(Value::String).collect(),
        other => bail!("unknown eval-catalog operation {other}"),
    };
    Ok(Value::Array(out))
}
