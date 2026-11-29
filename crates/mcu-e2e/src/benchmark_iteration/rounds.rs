//! The smoke round of the suite: selection, refused reports, triage, sparse evidence, paired
//! baselines, and the pinning checks that close the suite.
use super::{Suite, items, key, lines, oracle, refs, same, task_key, with};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, path::Path};

/// What later scenarios need from the smoke round.
pub(crate) struct Smoke {
    pub plan: Value,
    pub plan_path: String,
    pub state: String,
    pub report_path: String,
    pub previous: String,
    pub analyzed: String,
}

/// One normalized trace of the smoke round.
fn trace(failed: &[Value], index: usize, layer: &str, terminal: bool) -> Value {
    json!({
        "family": "macarena",
        "task": failed[index]["task"],
        "requestId": format!("r-{index}"),
        "layer": layer,
        "phase": "execute",
        "status": "error",
        "terminal": terminal,
        "code": format!("{layer}_failure"),
        "expected": "native fixture state matches requested value",
        "durationMs": 5,
        "artifact": "trace.jsonl:1",
    })
}

fn analyze(
    suite: &Suite,
    plan: &str,
    report: &str,
    traces: Option<&str>,
    state: &str,
    out: &str,
) -> Vec<String> {
    let mut args = vec![
        "analyze".to_owned(),
        "--plan".into(),
        plan.into(),
        "--report".into(),
        report.into(),
    ];
    if let Some(traces) = traces {
        args.extend(["--traces".to_owned(), traces.into()]);
    }
    args.extend([
        "--state".to_owned(),
        state.into(),
        "--out".into(),
        suite.path(out),
    ]);
    args
}

pub(crate) fn smoke(suite: &mut Suite) -> Result<Smoke> {
    let catalog: Vec<Value> = (0..15)
        .map(|index| json!({"family": "macarena", "task": format!("task-{index:02}"), "verificationSuite": "native-actions"}))
        .collect();
    let previous = suite.path("previous.json");
    let rows: Vec<Value> = catalog
        .iter()
        .map(|task| {
            let name = task["task"].as_str().unwrap_or_default();
            with(
                task,
                json!({
                    "outcome": "passed",
                    "status": "done",
                    "score": 1,
                    "episode": format!("episodes/{name}"),
                    "instruction": format!("Complete {name}"),
                    "costUsd": 0.01,
                    "errors": {},
                }),
            )
        })
        .collect();
    suite.json(&previous, &json!({"round": "baseline", "results": rows}))?;
    // The supplied command would leave a file behind if anything ran it.
    let request = json!({
        "round": "smoke-fixture",
        "mode": "smoke",
        "commit": "a".repeat(40),
        "protocol": {"model": "synthetic", "environment": "fixture-v1", "delayScale": 0.3},
        "catalog": catalog,
        "targets": [key(14)],
        "canaries": 10,
        "limits": {"maxRounds": 9, "maxCostUsd": 10, "maxElapsedMs": 100000},
        "plateau": {"rounds": 3, "minScoreGain": 0.01, "minLatencyGain": 0.01},
        "commands": [{"name": "lab-round", "argv": ["/usr/bin/touch", suite.path("must-not-exist")]}],
    });
    suite.request = request.clone();
    suite.rows = rows.clone();
    let input = suite.input.clone();
    let plan_path = suite.path("plan.json");
    let state = suite.path("state.json");
    suite.json(&input, &request)?;
    suite.ok(&[
        "plan",
        "--input",
        &input,
        "--previous",
        &previous,
        "--out",
        &plan_path,
    ])?;
    let plan = suite.read(&plan_path)?;
    same!(items(&plan["tasks"])?.len(), 11);
    let canaries: Vec<Value> = (0..10).map(|index| json!(key(index))).collect();
    same!(plan["canaryTasks"], json!(canaries));
    same!(plan["commands"][0]["execution"], "manual-only");
    suite.ok(&["commands", "--plan", &plan_path])?;
    same!(Path::new(&suite.path("must-not-exist")).exists(), false);
    suite.refused(&["plan", "--input", &input, "--out", &plan_path])?;
    suite.json(&input, &with(&request, json!({"canaries": 11})))?;
    suite.refused(&[
        "plan",
        "--input",
        &input,
        "--previous",
        &previous,
        "--out",
        &suite.path("too-many-canaries.json"),
    ])?;
    suite.json(&input, &request)?;
    suite.check("immutable smoke selection and commands remain data");

    suite.ok(&["status", "--plan", &plan_path, "--state", &state])?;
    let report_path = suite.path("report.json");
    let planned = items(&plan["tasks"])?;
    let mut selected = Vec::new();
    for row in &rows {
        if planned.contains(&json!(task_key(row)?)) {
            selected.push(row.clone());
        }
    }
    let report =
        json!({"round": request["round"], "results": selected, "planDigest": plan["digest"]});
    let rejected = |results: Option<Vec<Value>>, patch: Value, out: &str| -> Result<()> {
        let mut changed = with(&report, patch);
        if let Some(results) = results {
            changed["results"] = json!(results);
        }
        suite.json(&report_path, &changed)?;
        suite.refused(&refs(&analyze(
            suite,
            &plan_path,
            &report_path,
            None,
            &state,
            out,
        )))
    };
    rejected(
        Some([selected.clone(), vec![selected[0].clone()]].concat()),
        json!({}),
        "duplicate",
    )?;
    rejected(None, json!({"round": "other"}), "other")?;
    rejected(
        Some([selected.clone(), vec![rows[12].clone()]].concat()),
        json!({}),
        "unknown",
    )?;
    rejected(
        None,
        json!({"schemaVersion": 2, "modes": ["full"]}),
        "wrong-mode",
    )?;
    suite.check("duplicate, wrong-round and unplanned reports rejected");

    let failed: Vec<Value> = selected
        .iter()
        .enumerate()
        .map(|(index, row)| {
            if index < 6 {
                with(row, json!({"score": 0, "outcome": "wrong_result"}))
            } else {
                row.clone()
            }
        })
        .collect();
    let traces_path = suite.path("traces.jsonl");
    let recovered = with(
        &trace(&failed, 4, "product", false),
        json!({"status": "ok", "code": "completed"}),
    );
    fs::write(
        &traces_path,
        lines(&[
            with(
                &trace(&failed, 0, "product", true),
                json!({"toolArguments": "PRIVATE_TRACE_PAYLOAD", "credential": "PRIVATE_TRACE_PAYLOAD"}),
            ),
            trace(&failed, 1, "runner", true),
            trace(&failed, 2, "infrastructure", true),
            trace(&failed, 3, "model", true),
            trace(&failed, 4, "product", false),
            recovered,
        ])?,
    )?;
    suite.json(&report_path, &with(&report, json!({"results": failed})))?;
    let analyzed = suite.path("analysis");
    let analyze_smoke = analyze(
        suite,
        &plan_path,
        &report_path,
        Some(&traces_path),
        &state,
        "analysis",
    );
    suite.ok(&refs(&analyze_smoke))?;
    let analysis_file = format!("{analyzed}/analysis.json");
    let result = suite.read(&analysis_file)?;
    let classes: Vec<&Value> = items(&result["triage"])?
        .iter()
        .take(6)
        .map(|row| &row["classification"])
        .collect();
    same!(
        json!(classes),
        json!([
            "product",
            "runner",
            "infrastructure",
            "model",
            "needs_review",
            "needs_review"
        ])
    );
    same!(result["scores"][0]["valid"], 9);
    same!(result["stop"]["recommendation"], "stop_for_infrastructure");
    same!(result["comparison"]["paired"], 9);
    same!(result["comparison"]["comparable"], false);
    same!(
        fs::read_to_string(&analysis_file)?.contains("PRIVATE_TRACE_PAYLOAD"),
        false
    );
    same!(
        suite.read(&format!("{analyzed}/issues.json"))?["status"],
        "UNSENT"
    );
    let issues = items(&result["issues"])?;
    same!(issues.iter().all(|issue| issue["status"] == "UNSENT"), true);
    let product = issues
        .iter()
        .find(|issue| issue["classification"] == "product")
        .context("no product issue")?;
    same!(product["verificationSuites"][0], "native-actions");
    suite.ok(&refs(&analyze_smoke))?;
    let manifest = suite.read(&format!("{analyzed}/manifest.json"))?;
    let files = manifest["files"]
        .as_object()
        .context("the manifest lists no files")?;
    ensure!(!files.is_empty(), "the manifest lists no files");
    for (name, expected) in files {
        same!(
            json!(oracle::sha256(&fs::read(format!("{analyzed}/{name}"))?)?),
            *expected
        );
    }
    suite.check("terminal correlation, cautious triage, valid score, paired comparison and idempotent resume");

    let stalled_report = suite.path("stalled-report.json");
    let stalled_traces = suite.path("triage-traces.jsonl");
    suite.json(
        &stalled_report,
        &with(&report, json!({"results": selected[1..]})),
    )?;
    let stall = with(
        &trace(&failed, 0, "infrastructure", false),
        json!({"code": "operation_stalled", "expected": "operation_progress_or_terminal_result"}),
    );
    fs::write(
        &stalled_traces,
        format!("{}\n", serde_json::to_string(&stall)?),
    )?;
    suite.ok(&refs(&analyze(
        suite,
        &plan_path,
        &stalled_report,
        Some(&stalled_traces),
        &suite.path("stalled-state.json"),
        "stalled",
    )))?;
    let stalled = suite.read(&suite.path("stalled/analysis.json"))?;
    same!(stalled["stop"]["recommendation"], "stop_for_infrastructure");
    same!(items(&stalled["traceAlerts"])?.len(), 1);
    same!(items(&stalled["triage"])?.len(), 0);
    same!(stalled["scores"][0]["invalid"], 0);
    same!(items(&stalled["missingTasks"])?.len(), 1);
    suite.check("RM-084 sparse nonterminal stall preserves scores and pending tasks while requesting attention");

    let pending_traces = suite.path("pending-terminal-traces.jsonl");
    fs::write(
        &pending_traces,
        format!(
            "{}\n",
            serde_json::to_string(&trace(&failed, 0, "runner", true))?
        ),
    )?;
    suite.ok(&refs(&analyze(
        suite,
        &plan_path,
        &stalled_report,
        Some(&pending_traces),
        &suite.path("pending-terminal-state.json"),
        "pending-terminal",
    )))?;
    let pending = suite.read(&suite.path("pending-terminal/analysis.json"))?;
    same!(pending["stop"]["recommendation"], "stop_for_infrastructure");
    same!(pending["traceAlerts"][0]["terminal"], true);
    same!(pending["scores"][0]["invalid"], 0);
    same!(items(&pending["completedTasks"])?.len(), selected.len() - 1);
    suite.check(
        "pending terminal runner evidence raises attention without inventing a completed result",
    );

    let conflict_traces = suite.path("conflicts.jsonl");
    fs::write(
        &conflict_traces,
        lines(&[
            trace(&failed, 0, "product", true),
            trace(&failed, 0, "infrastructure", true),
        ])?,
    )?;
    suite.ok(&refs(&analyze(
        suite,
        &plan_path,
        &report_path,
        Some(&conflict_traces),
        &suite.path("conflict-state.json"),
        "conflict",
    )))?;
    let conflict = suite.read(&suite.path("conflict/analysis.json"))?;
    same!(conflict["triage"][0]["classification"], "needs_review");
    same!(conflict["triage"][0]["confidence"], "low");
    same!(conflict["scores"][0]["invalid"], 1);

    let invalid_baseline = suite.path("invalid-baseline.json");
    let mut baseline_rows = rows.clone();
    baseline_rows[0] = with(
        &rows[0],
        json!({"classification": "runner", "score": 0, "outcome": "wrong_result"}),
    );
    suite.json(
        &invalid_baseline,
        &json!({"round": "invalid-baseline", "schemaVersion": 2, "results": baseline_rows}),
    )?;
    let paired_plan_path = suite.path("paired-plan.json");
    suite.json(
        &input,
        &with(&request, json!({"targets": [key(0), key(14)]})),
    )?;
    suite.ok(&[
        "plan",
        "--input",
        &input,
        "--previous",
        &invalid_baseline,
        "--out",
        &paired_plan_path,
    ])?;
    let paired_plan = suite.read(&paired_plan_path)?;
    suite.json(&input, &request)?;
    same!(items(&paired_plan["tasks"])?.len(), 12);
    same!(
        items(&paired_plan["canaryTasks"])?.contains(&json!(key(0))),
        false
    );
    let paired_report = suite.path("paired-report.json");
    let paired_tasks = items(&paired_plan["tasks"])?;
    let mut paired_rows = Vec::new();
    for row in &rows {
        if paired_tasks.contains(&json!(task_key(row)?)) {
            paired_rows.push(row.clone());
        }
    }
    suite.json(&paired_report, &json!({"round": request["round"], "planDigest": paired_plan["digest"], "results": paired_rows}))?;
    suite.ok(&refs(&analyze(
        suite,
        &paired_plan_path,
        &paired_report,
        None,
        &suite.path("paired-state.json"),
        "paired",
    )))?;
    same!(
        suite.read(&suite.path("paired/analysis.json"))?["comparison"]["paired"],
        11
    );
    suite.check("cross-layer causes stay unresolved and known-invalid baseline rows are excluded from canaries");

    Ok(Smoke {
        plan,
        plan_path,
        state,
        report_path,
        previous,
        analyzed,
    })
}

/// The checks that close the suite: another plan, altered history, pinned bytes.
pub(crate) fn pinning(suite: &mut Suite, smoke: &Smoke, history: &[String]) -> Result<()> {
    let (request, rows, input) = (
        suite.request.clone(),
        suite.rows.clone(),
        suite.input.clone(),
    );
    suite.refused(&[
        "status",
        "--plan",
        &suite.path("full-fixture-0.json"),
        "--state",
        &smoke.state,
    ])?;
    let altered_path = suite.path("altered-history.json");
    suite.json(
        &altered_path,
        &with(&suite.read(&history[0])?, json!({"costUsd": 0})),
    )?;
    let repeated_plan_path = suite.path("repeated-plan.json");
    let mut protocol = request["protocol"].clone();
    protocol["delayScale"] = json!(1);
    suite.json(&input, &with(&request, json!({"round": "full-fixture-2", "mode": "full", "protocol": protocol, "commit": "b".repeat(40)})))?;
    suite.ok(&["plan", "--input", &input, "--out", &repeated_plan_path])?;
    let repeated_plan = suite.read(&repeated_plan_path)?;
    let repeated_report = suite.path("repeated-report.json");
    suite.json(
        &repeated_report,
        &json!({"round": "full-fixture-2", "results": rows, "planDigest": repeated_plan["digest"]}),
    )?;
    let with_history = |suite: &Suite, state: &str, out: &str, earlier: &str| -> Result<()> {
        let mut args = analyze(
            suite,
            &repeated_plan_path,
            &repeated_report,
            None,
            &suite.path(state),
            out,
        );
        args.extend(["--history".to_owned(), earlier.to_owned()]);
        suite.refused(&refs(&args))
    };
    with_history(
        suite,
        "bad-history-state.json",
        "bad-history",
        &altered_path,
    )?;
    suite.check("resume rejects a different plan and modified analysis history");

    with_history(
        suite,
        "repeated-round-state.json",
        "repeated-round",
        &history[2],
    )?;
    let pinned = format!("{}/analysis.json", smoke.analyzed);
    let pinned_bytes = fs::read(&pinned)?;
    fs::write(&pinned, [pinned_bytes.as_slice(), b"\n"].concat())?;
    suite.refused(&[
        "status",
        "--plan",
        &smoke.plan_path,
        "--state",
        &smoke.state,
    ])?;
    fs::write(&pinned, &pinned_bytes)?;
    suite.check(
        "checkpointed analysis bytes cannot change and current round cannot be supplied as history",
    );

    let baseline_bytes = fs::read(&smoke.previous)?;
    fs::write(&smoke.previous, [baseline_bytes.as_slice(), b"\n"].concat())?;
    suite.refused(&refs(&analyze(
        suite,
        &smoke.plan_path,
        &smoke.report_path,
        None,
        &smoke.state,
        "changed-baseline",
    )))?;
    fs::write(&smoke.previous, &baseline_bytes)?;
    suite.check("baseline bytes are pinned and bundle artifact hashes independently verify");
    Ok(())
}
