//! Offline analysis of one round: populations and scores, comparison with the previous round,
//! failure triage, draft issue batches and warnings. Stopping criteria are in `stopping`.
use super::js::{self, Json};
use super::loose;
use super::plan::invalid_report_row;
use super::stopping;
use super::triage::{issue_batches, rate, triage, wilson};
use super::value::{
    self, Outcome, array_of, count, digest, has, is, list, need, strings, task_key, text,
    unique_strings,
};

fn passed(row: &Json) -> bool {
    is(row.get("outcome"), "passed")
}

fn unreachable(row: &Json) -> bool {
    is(row.get("outcome"), "unreachable")
}

fn terminal_error(trace: &Json) -> bool {
    trace.get("terminal") == Some(&Json::Bool(true)) && is(trace.get("status"), "error")
}

fn runner_or_infrastructure(trace: &Json) -> bool {
    matches!(text(trace, "layer"), "infrastructure" | "runner")
}

fn distinct_members(items: &[Json], key: &str) -> bool {
    let members: Vec<Option<&Json>> = items.iter().map(|item| item.get(key)).collect();
    members.iter().enumerate().all(|(at, member)| {
        members[..at].iter().all(|earlier| match (earlier, member) {
            (None, None) => false,
            (Some(a), Some(b)) => !value::same(a, b),
            _ => true,
        })
    })
}

/// `analyze`. `plan`, `report`, `traces` and `previous` are validated. `history` holds earlier
/// analyses as read. `sources` names the exact input bytes.
#[allow(clippy::too_many_arguments)]
pub fn analyze(
    plan: &Json,
    report: &Json,
    traces: &[Json],
    previous: Option<&Json>,
    history: &[Json],
    sources: Json,
    elapsed_ms: f64,
    collator: &js::Collator,
) -> Outcome<Json> {
    let plan_digest = text(plan, "digest");
    let plan_tasks = strings(plan, "tasks");
    let results = list(report, "results");
    need(
        report.get("round") == plan.get("round"),
        &format!(
            "report round {} does not match {}",
            text(report, "round"),
            text(plan, "round")
        ),
    )?;
    let attested_digest = is(report.get("planDigest"), plan_digest);
    need(
        report.get("planDigest").is_none() || attested_digest,
        "report planDigest mismatch",
    )?;
    let modes = list(report, "modes");
    need(
        modes.iter().all(|mode| {
            mode == plan.get("mode").unwrap_or(&Json::Null) || is(Some(mode), "unspecified")
        }),
        "report mode does not match the plan",
    )?;
    need(
        results.iter().all(|row| has(&plan_tasks, &task_key(row))),
        "report contains an unplanned task",
    )?;
    let reported: Vec<String> = results.iter().map(task_key).collect();
    let mode_verified = !modes.iter().any(|mode| is(Some(mode), "unspecified"));
    need(
        traces
            .iter()
            .all(|trace| has(&plan_tasks, &task_key(trace))),
        "trace does not correlate to a planned task",
    )?;
    for item in history {
        // The frozen predicate reads a member of each item in turn and stops at the first
        // item that fails it.
        if *item == Json::Null {
            return Err("null is not an object (evaluating 'item.schemaVersion')".into());
        }
        need(
            item.get("schemaVersion") == Some(&Json::Number(1.0))
                && is(item.get("digest"), &value::digest_without(item))
                && item.get("planDigest") != plan.get("digest")
                && item.get("round") != plan.get("round"),
            "history digest mismatch or current round included in history",
        )?;
    }
    need(
        distinct_members(history, "planDigest") && distinct_members(history, "round"),
        "duplicate history round",
    )?;

    let mut triaged: Vec<Json> = results
        .iter()
        .filter(|row| !passed(row) && !unreachable(row))
        .map(|row| triage(row, list(plan, "catalog"), traces))
        .collect();
    triaged.sort_by(|left, right| collator.compare(text(left, "task"), text(right, "task")));
    let mut invalid: Vec<String> = traces
        .iter()
        .filter(|trace| terminal_error(trace) && runner_or_infrastructure(trace))
        .map(task_key)
        .collect();
    // Explicit RM-084/legacy invalid classifications affect populations, not causal triage.
    invalid.extend(
        results
            .iter()
            .filter(|row| invalid_report_row(row))
            .map(task_key),
    );
    let valid_row = |row: &Json| !unreachable(row) && !has(&invalid, &task_key(row));
    let trace_alerts: Vec<Json> = traces
        .iter()
        .filter(|trace| {
            is(trace.get("status"), "error")
                && runner_or_infrastructure(trace)
                && (trace.get("terminal") == Some(&Json::Bool(true))
                    || is(trace.get("code"), "operation_stalled")
                    || is(trace.get("phase"), "trace_ingestion"))
        })
        .cloned()
        .collect();
    let families = unique_strings(
        list(plan, "catalog")
            .iter()
            .map(|task| text(task, "family").to_owned()),
    );
    let scores: Vec<Json> = families
        .iter()
        .filter(|family| {
            plan_tasks
                .iter()
                .any(|key| key.starts_with(&format!("{family}/")))
        })
        .map(|family| {
            let rows: Vec<&Json> = results
                .iter()
                .filter(|row| text(row, "family") == family)
                .collect();
            let planned = plan_tasks
                .iter()
                .filter(|key| key.starts_with(&format!("{family}/")))
                .count();
            let tally = |test: &dyn Fn(&Json) -> bool| rows.iter().filter(|row| test(row)).count();
            let all_passed = tally(&passed);
            let valid_passed = tally(&|row| passed(row) && !has(&invalid, &task_key(row)));
            let unreached = tally(&unreachable);
            let valid = tally(&valid_row);
            value::object(vec![
                ("family", Json::string(family.as_str())),
                ("planned", count(planned)),
                ("observed", count(rows.len())),
                ("missing", Json::Number(planned as f64 - rows.len() as f64)),
                ("passed", count(all_passed)),
                ("validPassed", count(valid_passed)),
                ("unreachable", count(unreached)),
                (
                    "invalid",
                    count(tally(&|row| has(&invalid, &task_key(row)))),
                ),
                ("reachable", count(rows.len() - unreached)),
                ("valid", count(valid)),
                ("rawRate", rate(all_passed, rows.len())),
                ("validRate", rate(valid_passed, valid)),
                ("wilson95", wilson(valid_passed as f64, valid as f64)),
            ])
        })
        .collect();

    let prior_rows = previous.map_or(&[][..], |previous| list(previous, "results"));
    let before = |key: &str| prior_rows.iter().find(|row| task_key(row) == key);
    let previous_sha = sources
        .get("previous")
        .and_then(|previous| previous.get("sha256"));
    // `history.find(...)`: the earlier analysis of the report this plan compares with. Without
    // a previous report the wanted hash is `undefined`, which only a missing member equals.
    let mut baseline = None;
    for item in history {
        let report = loose::read(item.get("sources"), "report", "item.sources.report")?;
        let sha = loose::read(report, "sha256", "item.sources.report.sha256")?;
        if loose::strict(sha, previous_sha, false) {
            baseline = Some(item);
            break;
        }
    }
    let mut paired: Vec<(&Json, &Json)> = Vec::new();
    for row in results {
        let Some(earlier) = before(&task_key(row)) else {
            continue;
        };
        if !valid_row(row) || unreachable(earlier) || invalid_report_row(earlier) {
            continue;
        }
        // Read only for a row that reaches this test, as the frozen filter does.
        let in_baseline = match baseline {
            None => true,
            Some(baseline) => loose::includes(
                baseline.get("validTasks"),
                &Json::String(task_key(row)),
                "baseline.validTasks.includes",
            )?,
        };
        if in_baseline {
            paired.push((row, earlier));
        }
    }
    // `a && b && baseline.attested && ...` has the value of its first falsy operand, so a
    // missing or falsy `attested` of another type is what the analysis records. `None` is
    // `undefined`: the member is then left out.
    let comparable: Option<Json> = match baseline {
        None => Some(Json::Bool(false)),
        Some(baseline)
            if baseline.get("protocolHash") != plan.get("protocolHash")
                || baseline.get("mode") != plan.get("mode") =>
        {
            Some(Json::Bool(false))
        }
        Some(baseline) if !js::truthy(baseline.get("attested")) => {
            baseline.get("attested").cloned()
        }
        Some(_) => Some(Json::Bool(mode_verified && attested_digest)),
    };
    let sorted = |mut keys: Vec<String>| {
        value::sort_strings(&mut keys);
        array_of(keys)
    };
    let pick = |test: &dyn Fn(&Json, &Json) -> bool| {
        sorted(
            paired
                .iter()
                .filter(|(row, earlier)| test(row, earlier))
                .map(|(row, _)| task_key(row))
                .collect(),
        )
    };
    let mut comparison_members = Vec::new();
    if let Some(comparable) = comparable.clone() {
        comparison_members.push(("comparable", comparable));
    }
    comparison_members.extend([
        ("paired", count(paired.len())),
        (
            "fixed",
            pick(&|row, earlier| passed(row) && !passed(earlier)),
        ),
        (
            "regressed",
            pick(&|row, earlier| !passed(row) && passed(earlier)),
        ),
        (
            "missingNow",
            sorted(
                prior_rows
                    .iter()
                    .map(task_key)
                    .filter(|key| has(&plan_tasks, key) && !has(&reported, key))
                    .collect(),
            ),
        ),
        (
            "added",
            sorted(
                results
                    .iter()
                    .map(task_key)
                    .filter(|key| before(key).is_none())
                    .collect(),
            ),
        ),
    ]);
    let comparison = value::object(comparison_members);

    let issues = issue_batches(&triaged);
    let missing: Vec<String> = plan_tasks
        .iter()
        .filter(|key| !has(&reported, key))
        .cloned()
        .collect();
    let mut warnings = vec![
        "Confidence intervals describe this selected task set; they are not proof of generalization or statistical equivalence.",
        "Trace attribution is evidence supplied by the caller and remains subject to causal review.",
    ];
    if is(plan.get("mode"), "smoke") {
        warnings.push("Smoke uses selected tasks and shortened delays; do not publish it as a full benchmark score.");
    }
    if text(report, "planDigest").is_empty() {
        warnings.push("Legacy report has no plan digest: runtime/build provenance is unverified and plateau is disabled.");
    }
    if !mode_verified {
        warnings.push("Report includes an unspecified run mode: comparison is descriptive and plateau is disabled.");
    }
    if results.iter().any(|row| row.get("costUsd").is_none()) {
        warnings.push("Some rows have no cost measurement: reported spend is partial and the spend budget cannot be fully assessed.");
    }
    if elapsed_ms == 0.0 {
        warnings.push("No positive elapsed measurement was supplied; the elapsed budget cannot account for this round.");
    }
    if previous.is_some() && !js::truthy(comparable.as_ref()) {
        warnings.push("Prior report comparison is descriptive only: matching protocol and plan provenance were not established.");
    }
    let member = |key: &str| plan.get(key).cloned().unwrap_or(Json::Null);
    let keys_where = |test: &dyn Fn(&Json) -> bool| {
        sorted(
            results
                .iter()
                .filter(|row| test(row))
                .map(task_key)
                .collect(),
        )
    };
    let cost = results
        .iter()
        .fold(0.0, |sum, row| match row.get("costUsd") {
            Some(Json::Number(cost)) => sum + cost,
            _ => sum,
        });
    let mut base = value::object(vec![
        ("schemaVersion", Json::Number(1.0)),
        ("planDigest", Json::string(plan_digest)),
        ("round", member("round")),
        ("mode", member("mode")),
        ("commit", member("commit")),
        ("protocolHash", member("protocolHash")),
        ("catalogHash", member("catalogHash")),
        ("taskSetHash", Json::String(digest(&member("tasks")))),
        ("plateauHash", Json::String(digest(&member("plateau")))),
        ("sources", sources),
        ("attested", Json::Bool(attested_digest && mode_verified)),
        ("complete", Json::Bool(missing.is_empty())),
        ("completedTasks", sorted(reported.clone())),
        ("validTasks", keys_where(&valid_row)),
        (
            "passedTasks",
            keys_where(&|row| passed(row) && !has(&invalid, &task_key(row))),
        ),
        ("missingTasks", array_of(missing)),
        ("costUsd", Json::Number(cost)),
        (
            "iterationLatencyMs",
            report
                .get("iterationLatencyMs")
                .cloned()
                .unwrap_or(Json::Null),
        ),
        ("elapsedMs", Json::Number(elapsed_ms)),
        ("scores", Json::Array(scores)),
        ("comparison", comparison),
        ("triage", Json::Array(triaged)),
        ("traceAlerts", Json::Array(trace_alerts)),
        ("issues", Json::Array(issues)),
        (
            "warnings",
            array_of(warnings.into_iter().map(str::to_owned)),
        ),
    ]);
    let stop = stopping::decide(plan, &base, history)?;
    value::set(&mut base, "stop", stop);
    let own = digest(&base);
    value::set(&mut base, "digest", Json::String(own));
    Ok(base)
}
