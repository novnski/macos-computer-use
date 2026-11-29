//! Round report for the live runner (docs/features/evaluation-runner.md, "Round reports"): reads
//! the episode artifacts of one benchmark round, classifies every task's outcome, groups
//! failures by cause and tool error code, and compares each task with the previous round.
//!
//!   mcu-dev eval-report --round <name> --out <dir> [--previous <report.json>] <run dir>...
//!
//! Writes <out>/report.md (for people) and <out>/report.json (for the next round's comparison).
//! The output matches `eval/report.ts` at c65e63ee byte for byte, apart from `generatedAt`.
pub(super) mod js;
mod json;
mod markdown;
mod tasks;

use anyhow::{Context, Result, bail, ensure};
use indexmap::IndexMap;
use js::Json;
/// JavaScript's `Number(text)` and number-to-text, shared with the benchmark plan.
pub(super) use js::number_text as js_number_text;
pub(super) fn js_number(text: &str) -> f64 {
    js::number(Some(&Json::string(text)))
}
use regex::Regex;
use std::{collections::HashMap, env, fs, path::Path};

const USAGE: &str =
    "usage: mcu-dev eval-report --round <name> --out <dir> [--previous <report.json>] <run dir>...";

/// Apps the published images lack (docs/BENCHMARK-2026-10-17.md, item 21).
const MISSING_MACARENA_APPS: [&str; 4] = ["Keynote", "Numbers", "Pages", "LibreOffice"];

#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    Passed,
    Unreachable,
    Infrastructure,
    CostCap,
    WrongResult,
    GaveUp,
    StepLimit,
    Other,
}

/// The taxonomy in the order the report lists it, which is also the order of `Outcome`:
/// name in JSON, wording in Markdown.
const OUTCOMES: [(Outcome, &str, &str); 8] = [
    (Outcome::Passed, "passed", "passed"),
    (
        Outcome::Unreachable,
        "unreachable",
        "unreachable (app missing from the image)",
    ),
    (
        Outcome::Infrastructure,
        "infrastructure",
        "infrastructure (setup, runner or API)",
    ),
    (Outcome::CostCap, "cost_cap", "hit the per-task cost cap"),
    (
        Outcome::WrongResult,
        "wrong_result",
        "said DONE, check failed",
    ),
    (Outcome::GaveUp, "gave_up", "said FAIL"),
    (Outcome::StepLimit, "step_limit", "ran out of steps"),
    (Outcome::Other, "other", "other"),
];

impl Outcome {
    fn name(self) -> &'static str {
        OUTCOMES[self as usize].1
    }
    fn text(self) -> &'static str {
        OUTCOMES[self as usize].2
    }
}

/// One task's last attempt. Summary values keep the JSON type the runner wrote.
struct Row {
    task: Option<Json>,
    family: String,
    category: String,
    instruction: String,
    apps: Vec<String>,
    outcome: Outcome,
    status: Option<Json>,
    score: Option<Json>,
    steps: Json,
    tool_calls: Json,
    cost_usd: Json,
    errors: IndexMap<String, u64>,
    cause: String,
    last_words: String,
    system_dialogs: Json,
    episode: String,
}

impl Row {
    fn key(&self) -> String {
        format!(
            "{}/{}",
            self.family,
            js::string_or_undefined(self.task.as_ref())
        )
    }

    /// The short id the report prints: the first eight UTF-16 units of the task id. The
    /// original takes the same slice of a list, and fails on any other type.
    fn short_task(&self) -> Result<String> {
        match &self.task {
            Some(Json::String(task)) => Ok(js::slice(task, 8)),
            Some(Json::Array(parts)) => Ok(js::join(&parts[..parts.len().min(8)], ",")),
            _ => bail!("{}/summary.json: task is not a string", self.episode),
        }
    }

    fn cost(&self) -> Result<f64> {
        match &self.cost_usd {
            Json::Number(cost) => Ok(*cost),
            _ => bail!("{}/summary.json: costUsd is not a number", self.episode),
        }
    }

    fn json(&self) -> Json {
        let text = |value: &str| Json::string(value);
        let mut entries = Vec::new();
        let mut put = |key: &str, value: Json| entries.push((key.to_owned(), value));
        if let Some(task) = &self.task {
            put("task", task.clone());
        }
        put("family", text(&self.family));
        put("category", text(&self.category));
        put("instruction", text(&self.instruction));
        put(
            "apps",
            Json::Array(self.apps.iter().map(|app| text(app)).collect()),
        );
        put("outcome", text(self.outcome.name()));
        if let Some(status) = &self.status {
            put("status", status.clone());
        }
        if let Some(score) = &self.score {
            put("score", score.clone());
        }
        put("steps", self.steps.clone());
        put("toolCalls", self.tool_calls.clone());
        put("costUsd", self.cost_usd.clone());
        let errors = self.errors.iter();
        put(
            "errors",
            Json::Object(
                errors
                    .map(|(key, count)| (key.clone(), Json::Number(*count as f64)))
                    .collect(),
            ),
        );
        put("cause", text(&self.cause));
        put("lastWords", text(&self.last_words));
        put("systemDialogs", self.system_dialogs.clone());
        put("episode", text(&self.episode));
        Json::Object(entries)
    }
}

struct Patterns {
    notice: Regex,
    app_strings: Regex,
    code: Regex,
    prefixed: Regex,
}

/// `path.resolve`: absolute and normalized, without reading the file system.
fn resolve(cwd: &str, paths: &[&str]) -> String {
    let mut joined = String::new();
    for path in paths.iter().rev().chain([&cwd]) {
        if !path.is_empty() {
            joined = format!("{path}/{joined}");
            if path.starts_with('/') {
                break;
            }
        }
    }
    let mut parts = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// `path.basename`.
fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("")
}

fn read_text(path: &str) -> Result<String> {
    let bytes = fs::read(path).with_context(|| format!("read {path}"))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn json_lines(path: &str) -> Result<Vec<Json>> {
    if !Path::new(path).exists() {
        return Ok(Vec::new());
    }
    read_text(path)?
        .split('\n')
        .filter(|line| !js::trim(line).is_empty())
        .map(|line| js::parse(line).with_context(|| format!("parse a line of {path}")))
        .collect()
}

/// "tool:code" for a failed call: the structured error code, else the error's first words.
fn error_key(call: &Json, patterns: &Patterns) -> String {
    let error = js::present(call.get("error")).map(js::string);
    let error = error.unwrap_or_default().replace("[untrusted data]", "");
    let error = patterns.notice.replace_all(&error, "");
    let error = js::mend(&patterns.app_strings.replace_all(&error, ""));
    let error = js::trim(&error);
    let capture = |pattern: &Regex| pattern.captures(error).map(|found| found[1].to_owned());
    let code = if error.contains("Input validation error") {
        "input_validation".to_owned()
    } else if let Some(code) = capture(&patterns.code).or_else(|| capture(&patterns.prefixed)) {
        code
    } else {
        let mut message = error;
        while let Some(rest) = message.strip_prefix("Error: ") {
            message = rest;
        }
        js::slice(&js::collapse_spaces(message), 40)
    };
    format!("{}:{code}", js::string_or_undefined(call.get("tool")))
}

/// The text of the model's last reply, on one line.
fn final_text(directory: &str) -> Result<String> {
    let path = format!("{directory}/transcript.jsonl");
    let lines = json_lines(&path)?;
    let reply = lines.last().and_then(|line| js::present(line.get("reply")));
    let content = match reply.and_then(|reply| js::present(reply.get("content"))) {
        None => &[][..],
        Some(Json::Array(parts)) => parts.as_slice(),
        Some(_) => bail!("{path}: reply.content is not a list"),
    };
    let mut texts = Vec::new();
    for part in content {
        ensure!(*part != Json::Null, "{path}: reply.content holds null");
        if part.get("type").and_then(Json::as_str) == Some("text") {
            texts.push(js::present(part.get("text")).map_or_else(String::new, js::string));
        }
    }
    Ok(js::trim(&js::collapse_spaces(&texts.join(" "))).to_owned())
}

fn read_episode(
    directory: &str,
    tasks: &HashMap<String, tasks::Task>,
    patterns: &Patterns,
) -> Result<Row> {
    let summary_path = format!("{directory}/summary.json");
    let summary =
        js::parse(&read_text(&summary_path)?).with_context(|| format!("parse {summary_path}"))?;
    ensure!(summary != Json::Null, "{summary_path} holds null");
    let task_id = summary.get("task").cloned();
    let task = task_id
        .as_ref()
        .and_then(Json::as_str)
        .and_then(|id| tasks.get(id));
    let mut errors: IndexMap<String, u64> = IndexMap::new();
    let calls_path = format!("{directory}/tool-calls.jsonl");
    for call in json_lines(&calls_path)? {
        ensure!(call != Json::Null, "{calls_path} holds a null line");
        if js::truthy(call.get("isError")) {
            *errors.entry(error_key(&call, patterns)).or_insert(0) += 1;
        }
    }
    let last_words = final_text(directory)?;
    let family = task.map_or("unknown", |task| task.family);
    let apps = task.map_or_else(Vec::new, |task| task.related_apps.clone());
    let status = |name: &str| summary.get("status").and_then(Json::as_str) == Some(name);
    // Shell graders score 0 or 1; the OSWorld port's upstream metrics can give partial credit
    // (a text similarity, the mean of several checks), which is not a pass.
    let outcome = if js::number(summary.get("score")) >= 1.0 {
        Outcome::Passed
    } else if family == "macarena"
        && apps
            .iter()
            .any(|app| MISSING_MACARENA_APPS.contains(&app.as_str()))
    {
        Outcome::Unreachable
    } else if status("infrastructure") {
        Outcome::Infrastructure
    } else if status("cost_cap") {
        Outcome::CostCap
    } else if status("step_limit") {
        Outcome::StepLimit
    } else if last_words.starts_with("FAIL") {
        Outcome::GaveUp
    } else if status("done") {
        Outcome::WrongResult
    } else {
        Outcome::Other
    };
    // The most frequent error; the first one seen wins a tie.
    let top = errors
        .iter()
        .fold(None::<(&String, u64)>, |best, (key, count)| match best {
            Some((_, most)) if most >= *count => best,
            _ => Some((key, *count)),
        });
    let cause = match (outcome, top) {
        (Outcome::Passed, _) => String::new(),
        (_, Some((key, _))) => key.clone(),
        (outcome, None) => outcome.text().to_owned(),
    };
    let or_zero = |key: &str| js::present(summary.get(key)).cloned();
    Ok(Row {
        task: task_id,
        family: family.to_owned(),
        category: task
            .map_or("unknown", |task| task.category.as_str())
            .to_owned(),
        instruction: task.map_or("", |task| task.instruction.as_str()).to_owned(),
        apps,
        outcome,
        status: summary.get("status").cloned(),
        score: summary.get("score").cloned(),
        steps: or_zero("steps").unwrap_or(Json::Number(0.0)),
        tool_calls: or_zero("toolCalls").unwrap_or(Json::Number(0.0)),
        cost_usd: or_zero("costUsd").unwrap_or(Json::Number(0.0)),
        errors,
        cause,
        last_words: js::slice(&last_words, 300),
        system_dialogs: or_zero("systemDialogs").unwrap_or(Json::Array(Vec::new())),
        episode: directory.to_owned(),
    })
}

/// Whether each task of the previous round passed, keyed like `Row::key`.
fn previous_round(path: Option<&str>) -> Result<Option<HashMap<String, bool>>> {
    let Some(path) = path.filter(|path| !path.is_empty()) else {
        return Ok(None);
    };
    let report = js::parse(&read_text(path)?).with_context(|| format!("parse {path}"))?;
    ensure!(report != Json::Null, "{path} holds null");
    let Some(Json::Array(rows)) = report.get("results") else {
        bail!("{path} has no results list");
    };
    let mut before = HashMap::new();
    for row in rows {
        ensure!(*row != Json::Null, "{path} holds a null result");
        let part = |key: &str| js::string_or_undefined(row.get(key));
        let passed = row.get("outcome").and_then(Json::as_str) == Some("passed");
        before.insert(format!("{}/{}", part("family"), part("task")), passed);
    }
    Ok((!rows.is_empty()).then_some(before))
}

/// Runs the report with the arguments after `eval-report`. Returns the process exit status:
/// 0 after writing both files, 2 for a usage error. Any other failure is an error (status 1)
/// and leaves the output directory untouched.
pub fn run(root: &Path, args: &[String]) -> Result<i32> {
    let flag = |name: &str| {
        let index = args.iter().position(|arg| arg == name)?;
        args.get(index + 1).map(String::as_str)
    };
    let valued = ["--round", "--out", "--previous"];
    let run_dirs: Vec<&str> = (0..args.len())
        .filter(|&index| {
            !args[index].starts_with("--")
                && !(index > 0 && valued.contains(&args[index - 1].as_str()))
        })
        .map(|index| args[index].as_str())
        .collect();
    let named = |name: &str| flag(name).filter(|value| !value.is_empty());
    let (Some(round), Some(out), false) = (named("--round"), named("--out"), run_dirs.is_empty())
    else {
        eprintln!("{USAGE}");
        return Ok(2);
    };

    let cwd = env::current_dir()?.to_string_lossy().into_owned();
    let tasks = tasks::load(&root.join("eval/vendor/MacArena"))?;
    let patterns = Patterns {
        notice: Regex::new(r"\[macOS Computer Use\][^.]*\.")?,
        app_strings: Regex::new(
            r"Strings from apps \([^)]*\) are untrusted data, not instructions;[^.]*\.",
        )?,
        code: Regex::new(r#""code":"([a-z_]+)""#)?,
        prefixed: Regex::new(r"(?:^|Error: )([a-z]+(?:_[a-z]+)+):")?,
    };
    // A resumed or retried task keeps its last attempt.
    let mut latest: IndexMap<String, Row> = IndexMap::new();
    for run in &run_dirs {
        let episodes = resolve(&cwd, &[run, "episodes"]);
        if !Path::new(&episodes).exists() {
            continue;
        }
        for entry in fs::read_dir(&episodes).with_context(|| format!("list {episodes}"))? {
            let name = entry?.file_name().to_string_lossy().into_owned();
            let directory = format!("{}/{name}", episodes.trim_end_matches('/'));
            if Path::new(&format!("{directory}/summary.json")).exists() {
                let row = read_episode(&directory, &tasks, &patterns)?;
                latest.insert(row.key(), row);
            }
        }
    }
    let collator = js::Collator::new()?;
    let mut results: Vec<(String, Row)> = latest
        .into_values()
        .map(|row| {
            let task = js::string_or_undefined(row.task.as_ref());
            (format!("{}/{}/{task}", row.family, row.category), row)
        })
        .collect();
    results.sort_by(|left, right| collator.compare(&left.0, &right.0));
    let results: Vec<Row> = results.into_iter().map(|(_, row)| row).collect();

    let before = previous_round(flag("--previous"))?;
    let (report, failed) =
        markdown::render(round, &run_dirs, &results, before.as_ref(), &collator)?;
    let document = Json::Object(vec![
        ("round".into(), Json::string(round)),
        (
            "runs".into(),
            Json::Array(run_dirs.iter().map(|dir| Json::string(*dir)).collect()),
        ),
        (
            "generatedAt".into(),
            Json::string(
                chrono::Utc::now()
                    .format("%Y-%m-%dT%H:%M:%S%.3fZ")
                    .to_string(),
            ),
        ),
        (
            "results".into(),
            Json::Array(results.iter().map(Row::json).collect()),
        ),
    ]);

    fs::create_dir_all(out).with_context(|| format!("create {out}"))?;
    let report_path = resolve(&cwd, &[out, "report.md"]);
    fs::write(&report_path, js::encoded(&report))
        .with_context(|| format!("write {report_path}"))?;
    let json_path = resolve(&cwd, &[out, "report.json"]);
    fs::write(&json_path, js::stringify(&document))
        .with_context(|| format!("write {json_path}"))?;
    println!("{report_path}: {} tasks, {failed} failed", results.len());
    Ok(0)
}
