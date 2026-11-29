//! RM-085 offline benchmark iteration controller (docs/features/benchmark-iteration.md). It
//! plans a round, analyzes its report, follows a watcher log and reports status. It never
//! executes a supplied command and starts no lab, model, shell or credential code.
//!
//!   mcu-dev eval-iteration plan|analyze|events|status|commands ...
//!
//! Plans, analysis bundles, the state checkpoint and every printed result match
//! `eval/iteration.ts` at c65e63ee byte for byte. The JavaScript value behavior they depend on
//! is shared with the round report: its `js` and `json` sources are compiled here as well.
mod analysis;
mod files;
// The round report owns these two files and keeps them private. Loading them here a second
// time shares the source without changing that module.
#[allow(dead_code, clippy::duplicate_mod)]
#[path = "eval_report/js.rs"]
mod js;
#[allow(dead_code, clippy::duplicate_mod)]
#[path = "eval_report/json.rs"]
mod json;
mod loose;
mod plan;
mod render;
mod state;
mod stopping;
mod triage;
mod value;

use js::Json;
use std::env;
use value::{Outcome, list, need, resolve, serialize, strings, text};

const USAGE: &str = "Offline benchmark iteration (no lab, model, shell or credentials):
  mcu-dev eval-iteration plan --input request.json [--previous report.json] --out plan.json
  mcu-dev eval-iteration analyze --plan plan.json --report report.json --state state.json --out DIR
      [--traces normalized.jsonl] [--history analysis.json ...] [--elapsed-ms N]
  mcu-dev eval-iteration events --plan plan.json --state state.json --log watcher.log
  mcu-dev eval-iteration status --plan plan.json --state state.json
  mcu-dev eval-iteration commands --plan plan.json
Plans and analysis bundles are immutable. Status, event cursors and completed tasks resume
through an atomic checkpoint. Commands only prints the operator-supplied argv; it never runs it.";

fn supported(command: &str) -> Option<&'static [&'static str]> {
    Some(match command {
        "plan" => &["input", "previous", "out"],
        "analyze" => &[
            "plan",
            "report",
            "state",
            "out",
            "traces",
            "history",
            "elapsed-ms",
        ],
        "events" => &["plan", "state", "log"],
        "status" => &["plan", "state"],
        "commands" => &["plan"],
        _ => return None,
    })
}

/// Names every JavaScript object inherits. The frozen controller looks a command up in a plain
/// object, so these names are found there and fail later than an unknown command does.
const INHERITED: [&str; 12] = [
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
    "__proto__",
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
];

struct Flags {
    cwd: String,
    values: Vec<(String, Vec<String>)>,
}

impl Flags {
    fn all(&self, name: &str) -> &[String] {
        self.values
            .iter()
            .find(|(key, _)| key == name)
            .map_or(&[], |(_, values)| values)
    }

    fn option(&self, name: &str) -> Option<&str> {
        self.all(name).first().map(String::as_str)
    }

    /// `path(name)`: a required flag, resolved against the working directory.
    fn path(&self, name: &str) -> Outcome<String> {
        match self.option(name) {
            Some(value) => Ok(resolve(&self.cwd, &[value])),
            None => Err(format!("--{name} is required")),
        }
    }
}

fn parse_flags(command: &str, args: &[String], cwd: String) -> Outcome<Flags> {
    let mut flags = Flags {
        cwd,
        values: Vec::new(),
    };
    let names = supported(command);
    for pair in args.chunks(2) {
        let flag = pair[0].as_str();
        let value = pair.get(1).map(String::as_str);
        let Some(name) = flag.strip_prefix("--") else {
            return Err(format!("invalid option/value: {flag}"));
        };
        let Some(names) = names else {
            // An inherited name has no list of flags to consult.
            return Err("supported[command].includes is not a function. (In 'supported[command].includes(flag.slice(2))', 'supported[command].includes' is undefined)".into());
        };
        need(
            names.contains(&name)
                && value.is_some_and(|value| !value.is_empty() && !value.starts_with("--")),
            &format!("invalid option/value: {flag}"),
        )?;
        let repeated = flags.values.iter_mut().find(|(key, _)| key == name);
        need(
            repeated.is_none() || name == "history",
            &format!("duplicate --{name}"),
        )?;
        let value = value.unwrap_or_default().to_owned();
        match flags.values.iter_mut().find(|(key, _)| key == name) {
            Some((_, values)) => values.push(value),
            None => flags.values.push((name.to_owned(), vec![value])),
        }
    }
    Ok(flags)
}

fn plan_command(flags: &Flags, collator: &js::Collator) -> Outcome<Json> {
    let (request, _) = files::json_input(&flags.path("input")?)?;
    let prior = match flags.option("previous") {
        Some(previous) => Some(files::json_input(&resolve(&flags.cwd, &[previous]))?),
        None => None,
    };
    if let Some((report, _)) = &prior {
        plan::validate_report(report)?;
    }
    let reference = prior.as_ref().map(|(_, loaded)| loaded.reference());
    let previous = prior
        .as_ref()
        .map(|(report, _)| report)
        .zip(reference.as_ref());
    let plan = plan::make_plan(&request, previous, collator)?;
    let out = flags.path("out")?;
    files::immutable(&out, &serialize(&plan), false)?;
    Ok(value::object(vec![
        ("ok", Json::Bool(true)),
        ("plan", Json::String(out)),
        ("digest", Json::string(text(&plan, "digest"))),
        ("tasks", value::count(list(&plan, "tasks").len())),
        ("execution", Json::string("manual-only")),
    ]))
}

fn events_command(flags: &Flags, plan: &Json) -> Outcome<Json> {
    let (state_path, plan_path, log_path) = (
        flags.path("state")?,
        flags.path("plan")?,
        flags.path("log")?,
    );
    files::guard_state_paths(
        &flags.cwd,
        &state_path,
        &[plan_path, log_path.clone()],
        None,
    )?;
    let log = files::load(&log_path, true)?;
    state::with_state(&state_path, plan, |state| {
        let events = state::parse_events(state, &log_path, &log.text)?;
        let shown = events.len().saturating_sub(20);
        Ok(value::object(vec![
            ("ok", Json::Bool(true)),
            ("newEvents", value::count(events.len())),
            ("events", Json::Array(events[shown..].to_vec())),
            ("omitted", value::count(shown)),
            (
                "attention",
                state.get("attention").cloned().unwrap_or(Json::Null),
            ),
        ]))
    })
}

fn analyze_command(flags: &Flags, plan: &Json, collator: &js::Collator) -> Outcome<Json> {
    let plan_digest = text(plan, "digest");
    let (report, report_file) = files::json_input(&flags.path("report")?)?;
    let trace_file = match flags.option("traces") {
        Some(traces) => Some(files::load(&resolve(&flags.cwd, &[traces]), false)?),
        None => None,
    };
    let mut rows = Vec::new();
    for line in trace_file
        .as_ref()
        .map_or("", |file| file.text.as_str())
        .split('\n')
    {
        if !js::trim(line).is_empty() {
            rows.push(files::parse(line)?);
        }
    }
    let traces = plan::validate_traces(&rows)?;
    let prior = match plan.get("previous") {
        Some(previous) => Some(files::json_input(text(previous, "path"))?),
        None => None,
    };
    if let Some((_, loaded)) = &prior {
        need(
            Some(loaded.sha256.as_str())
                == plan
                    .get("previous")
                    .map(|previous| text(previous, "sha256")),
            "previous report changed after the plan was created",
        )?;
    }
    let mut history = Vec::new();
    let mut history_files = Vec::new();
    for file in flags.all("history") {
        let (analysis, loaded) = files::json_input(&resolve(&flags.cwd, &[file]))?;
        history.push(analysis);
        history_files.push(loaded);
    }
    let elapsed = match flags.option("elapsed-ms") {
        Some(elapsed) => js::number(Some(&Json::string(elapsed))),
        None => 0.0,
    };
    need(
        elapsed.is_finite() && elapsed >= 0.0,
        "--elapsed-ms must be a finite non-negative number",
    )?;
    plan::validate_report(&report)?;
    if let Some((previous, _)) = &prior {
        plan::validate_report(previous)?;
    }
    let mut sources = vec![("report", report_file.reference())];
    if let Some(file) = &trace_file {
        sources.push(("traces", file.reference()));
    }
    if let Some((_, loaded)) = &prior {
        sources.push(("previous", loaded.reference()));
    }
    sources.push((
        "history",
        Json::Array(history_files.iter().map(files::Loaded::reference).collect()),
    ));
    let result = analysis::analyze(
        plan,
        &report,
        &traces,
        prior.as_ref().map(|(previous, _)| previous),
        &history,
        value::object(sources),
        elapsed,
        collator,
    )?;
    let folder = flags.path("out")?;
    let state_path = flags.path("state")?;
    let mut inputs = vec![flags.path("plan")?, report_file.path.clone()];
    inputs.extend(trace_file.iter().map(|file| file.path.clone()));
    inputs.extend(prior.iter().map(|(_, loaded)| loaded.path.clone()));
    inputs.extend(history_files.iter().map(|loaded| loaded.path.clone()));
    files::guard_state_paths(&flags.cwd, &state_path, &inputs, Some(&folder))?;
    let completed = strings(&result, "completedTasks");
    let analysis_path = resolve(&flags.cwd, &[&folder, "analysis.json"]);
    state::with_state(&state_path, plan, |state| {
        need(
            strings(state, "completedTasks")
                .iter()
                .all(|task| value::has(&completed, task)),
            "report lost completed tasks; observe before resuming",
        )?;
        let issues = value::object(vec![
            ("round", result.get("round").cloned().unwrap_or(Json::Null)),
            ("planDigest", Json::string(plan_digest)),
            ("sent", Json::Bool(false)),
            ("status", Json::string("UNSENT")),
            (
                "issues",
                result.get("issues").cloned().unwrap_or(Json::Null),
            ),
        ]);
        let artifacts = [
            ("analysis.json", serialize(&result)),
            ("dashboard.md", render::dashboard(&result)),
            ("issues.json", serialize(&issues)),
            ("issues.md", render::issue_markdown(&result)),
        ];
        for (name, content) in &artifacts {
            files::immutable(&resolve(&flags.cwd, &[&folder, name]), content, true)?;
        }
        let manifest = value::object(vec![
            ("schemaVersion", Json::Number(1.0)),
            ("planDigest", Json::string(plan_digest)),
            ("analysisDigest", Json::string(text(&result, "digest"))),
            (
                "files",
                value::object(
                    artifacts
                        .iter()
                        .map(|(name, content)| (*name, Json::String(value::hash_text(content))))
                        .collect(),
                ),
            ),
        ]);
        files::immutable(
            &resolve(&flags.cwd, &[&folder, "manifest.json"]),
            &serialize(&manifest),
            true,
        )?;
        let stop = result
            .get("stop")
            .and_then(|stop| stop.get("recommendation"));
        let attention =
            state.get("attention") == Some(&Json::Bool(true)) || state::needs_attention(stop);
        let complete = result.get("complete") == Some(&Json::Bool(true));
        value::set(state, "completedTasks", value::array_of(completed.clone()));
        value::set(
            state,
            "status",
            Json::string(if complete { "complete" } else { "in_progress" }),
        );
        value::set(state, "attention", Json::Bool(attention));
        value::set(
            state,
            "analysis",
            files::reference(&analysis_path, &value::hash_text(&artifacts[0].1)),
        );
        Ok(())
    })?;
    Ok(value::object(vec![
        ("ok", Json::Bool(true)),
        ("analysis", Json::String(analysis_path)),
        ("digest", Json::string(text(&result, "digest"))),
        (
            "decision",
            result
                .get("stop")
                .and_then(|stop| stop.get("recommendation"))
                .cloned()
                .unwrap_or(Json::Null),
        ),
        ("completed", value::count(completed.len())),
        ("missing", value::count(list(&result, "missingTasks").len())),
    ]))
}

/// The text for standard output, or the message of the error to report.
fn execute(args: &[String]) -> Outcome<String> {
    let command = match args.first().map(String::as_str) {
        None | Some("" | "--help" | "help") => return Ok(format!("{USAGE}\n")),
        Some(command) => command,
    };
    need(
        supported(command).is_some() || INHERITED.contains(&command),
        &format!("unknown command: {command}"),
    )?;
    let cwd = env::current_dir()
        .map_err(|error| error.to_string())?
        .to_string_lossy()
        .into_owned();
    let flags = parse_flags(command, &args[1..], cwd)?;
    let collator = js::Collator::new().map_err(|error| error.to_string())?;
    let printed = if command == "plan" {
        plan_command(&flags, &collator)?
    } else {
        let (plan, _) = files::json_input(&flags.path("plan")?)?;
        plan::validate_plan(&plan, &collator)?;
        match command {
            "commands" => value::object(vec![
                ("dryRun", Json::Bool(true)),
                ("planDigest", Json::string(text(&plan, "digest"))),
                (
                    "commands",
                    plan.get("commands").cloned().unwrap_or(Json::Null),
                ),
            ]),
            "status" => {
                let state_path = flags.path("state")?;
                files::guard_state_paths(&flags.cwd, &state_path, &[flags.path("plan")?], None)?;
                state::with_state(&state_path, &plan, |state| Ok(state::status(state, &plan)))?
            }
            "events" => events_command(&flags, &plan)?,
            "analyze" => analyze_command(&flags, &plan, &collator)?,
            // An inherited name passes the plan checks and then matches no command.
            _ => return Ok(String::new()),
        }
    };
    Ok(format!("{}\n", serialize(&printed)))
}

/// Runs the controller with the arguments after `eval-iteration` and returns the exit status:
/// 0 after printing the result, 1 after printing `benchmark iteration: <message>` on standard
/// error. A failed command publishes no artifact and leaves the state file as it was.
pub fn run(args: &[String]) -> i32 {
    match execute(args) {
        Ok(printed) => {
            print!("{}", js::encoded(&printed));
            0
        }
        Err(message) => {
            eprintln!("benchmark iteration: {}", js::encoded(&message));
            1
        }
    }
}
