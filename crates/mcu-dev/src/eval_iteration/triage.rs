//! Failure triage of the offline iteration controller: the cause of one failed row, score
//! intervals, and the draft issue batches that group failed rows.
use super::js::{self, Json};
use super::value::{self, array_of, digest, is, list, strings, task_key, text, unique_strings};

fn terminal_error(trace: &Json) -> bool {
    trace.get("terminal") == Some(&Json::Bool(true)) && is(trace.get("status"), "error")
}

/// The cause of one failed row. Only a terminal error in a single layer names a cause. Tool
/// errors or a failed grader alone do not.
pub fn triage(row: &Json, catalog: &[Json], traces: &[Json]) -> Json {
    let key = task_key(row);
    let evidence: Vec<Json> = traces
        .iter()
        .filter(|trace| task_key(trace) == key)
        .cloned()
        .collect();
    let terminal: Vec<&Json> = evidence
        .iter()
        .filter(|trace| terminal_error(trace))
        .collect();
    let causes = unique_strings(terminal.iter().map(|trace| text(trace, "layer").to_owned()));
    let cause = if causes.len() == 1 {
        terminal.first().copied()
    } else {
        None
    };
    let errors = match row.get("errors") {
        Some(Json::Object(counts)) if !counts.is_empty() => {
            let total = counts.iter().fold(0.0, |sum, (_, count)| match count {
                Json::Number(count) => sum + count,
                _ => sum,
            });
            format!("unstructured_error x{}", js::number_text(total))
        }
        _ => "none recorded".to_owned(),
    };
    let reason = match cause {
        Some(cause) => format!(
            "terminal {} evidence correlated to request {}",
            text(cause, "layer"),
            text(cause, "requestId")
        ),
        None if causes.len() > 1 => {
            "terminal evidence conflicts across layers; inspect causal chain".to_owned()
        }
        None => "no terminal correlated evidence; tool errors or a failed grader alone do not establish cause".to_owned(),
    };
    let expected = [
        cause.map_or("", |cause| text(cause, "expected")),
        text(row, "instruction"),
        "Inspect task instruction and grader to define expected state",
    ]
    .into_iter()
    .find(|candidate| !candidate.is_empty())
    .unwrap_or_default();
    let suite = catalog
        .iter()
        .find(|task| task_key(task) == key)
        .map_or("unassigned", |task| text(task, "verificationSuite"));
    value::object(vec![
        ("task", Json::String(key)),
        ("episode", Json::string(text(row, "episode"))),
        (
            "classification",
            Json::string(cause.map_or("needs_review", |cause| text(cause, "layer"))),
        ),
        (
            "confidence",
            Json::string(if cause.is_some() { "high" } else { "low" }),
        ),
        (
            "phase",
            Json::string(cause.map_or("unknown", |cause| text(cause, "phase"))),
        ),
        (
            "code",
            Json::string(cause.map_or("unattributed", |cause| text(cause, "code"))),
        ),
        ("reason", Json::String(reason)),
        (
            "observed",
            Json::String(format!(
                "{} / {} / score {}; tool errors: {errors}",
                text(row, "outcome"),
                text(row, "status"),
                js::number_text(value::number(row, "score"))
            )),
        ),
        ("expected", Json::string(expected)),
        ("verificationSuite", Json::string(suite)),
        ("evidence", Json::Array(evidence)),
    ])
}

/// The Wilson 95% score interval of `passed` out of `total`.
pub fn wilson(passed: f64, total: f64) -> Json {
    if total == 0.0 {
        return Json::Null;
    }
    let z = 1.96;
    let rate = passed / total;
    let denominator = 1.0 + (z * z) / total;
    let center = (rate + (z * z) / (2.0 * total)) / denominator;
    let margin = (z * ((rate * (1.0 - rate)) / total + (z * z) / (4.0 * total * total)).sqrt())
        / denominator;
    Json::Array(vec![
        Json::Number(f64::max(0.0, center - margin)),
        Json::Number(f64::min(1.0, center + margin)),
    ])
}

pub fn rate(part: usize, whole: usize) -> Json {
    if whole == 0 {
        Json::Null
    } else {
        Json::Number(part as f64 / whole as f64)
    }
}

/// Draft issue batches: failed rows grouped by classification, phase and code, in the order
/// the groups first appear.
pub fn issue_batches(triaged: &[Json]) -> Vec<Json> {
    let mut groups: Vec<(String, Json)> = Vec::new();
    for row in triaged {
        let member = |key: &str| row.get(key).cloned().unwrap_or(Json::Null);
        let group = value::compact(&Json::Array(vec![
            member("classification"),
            member("phase"),
            member("code"),
        ]));
        let at = match groups.iter().position(|(key, _)| *key == group) {
            Some(at) => at,
            None => {
                let id = digest(&Json::string(group.as_str()));
                groups.push((
                    group,
                    value::object(vec![
                        ("id", Json::string(&id[..12])),
                        ("status", Json::string("UNSENT")),
                        ("classification", member("classification")),
                        ("phase", member("phase")),
                        ("code", member("code")),
                        ("confidence", member("confidence")),
                        ("tasks", Json::Array(Vec::new())),
                        ("expected", Json::Array(Vec::new())),
                        ("verificationSuites", Json::Array(Vec::new())),
                        ("evidence", Json::Array(Vec::new())),
                    ]),
                ));
                groups.len() - 1
            }
        };
        let issue = &mut groups[at].1;
        let with = |issue: &Json, key: &str, extra: &str| {
            array_of(unique_strings(
                strings(issue, key).into_iter().chain([extra.to_owned()]),
            ))
        };
        let mut tasks = list(issue, "tasks").to_vec();
        tasks.push(member("task"));
        let expected = with(issue, "expected", text(row, "expected"));
        let suites = with(issue, "verificationSuites", text(row, "verificationSuite"));
        let of_evidence = |key: &str| {
            array_of(unique_strings(
                list(row, "evidence")
                    .iter()
                    .map(|trace| text(trace, key).to_owned()),
            ))
        };
        let mut evidence = list(issue, "evidence").to_vec();
        evidence.push(value::object(vec![
            ("task", member("task")),
            ("episode", member("episode")),
            ("observed", member("observed")),
            ("requestIds", of_evidence("requestId")),
            ("artifacts", of_evidence("artifact")),
        ]));
        value::set(issue, "tasks", Json::Array(tasks));
        value::set(issue, "expected", expected);
        value::set(issue, "verificationSuites", suites);
        value::set(issue, "evidence", Json::Array(evidence));
    }
    groups.into_iter().map(|(_, issue)| issue).collect()
}
