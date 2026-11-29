//! Plateau and budget scenarios: three comparable full rounds are only a plateau candidate, and
//! a partial round, another protocol, missing timing or provenance, other thresholds, a budget
//! or a regression cannot yield one.
use super::{Suite, items, refs, same, with, without};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

fn analyze(
    plan: &str,
    report: &str,
    state: String,
    out: String,
    history: &[String],
) -> Vec<String> {
    let mut args = vec![
        "analyze".to_owned(),
        "--plan".into(),
        plan.into(),
        "--report".into(),
        report.into(),
        "--state".into(),
        state,
        "--out".into(),
        out,
    ];
    for item in history {
        args.extend(["--history".to_owned(), item.clone()]);
    }
    args
}

/// One more full round with a changed request or report, analyzed after `earlier`.
fn variant(
    suite: &Suite,
    name: &str,
    request_patch: Value,
    report_patch: Value,
    absent: &[&str],
    earlier: &[String],
) -> Result<Value> {
    let plan = suite.path(&format!("{name}-plan.json"));
    let report = suite.path(&format!("{name}-report.json"));
    let mut protocol = suite.request["protocol"].clone();
    protocol["delayScale"] = json!(1);
    let mut request = with(
        &with(
            &suite.request,
            json!({"mode": "full", "protocol": protocol}),
        ),
        request_patch,
    );
    request["round"] = json!(name);
    suite.json(&suite.input, &request)?;
    suite.ok(&["plan", "--input", &suite.input, "--out", &plan])?;
    let planned = suite.read(&plan)?;
    let mut content = with(
        &json!({"round": name, "planDigest": planned["digest"], "results": suite.rows, "iterationLatencyMs": 1000}),
        report_patch,
    );
    for key in absent {
        content = without(&content, key);
    }
    suite.json(&report, &content)?;
    let args = analyze(
        &plan,
        &report,
        suite.path(&format!("{name}-state.json")),
        suite.path(name),
        earlier,
    );
    suite.ok(&refs(&args))?;
    suite.read(&suite.path(&format!("{name}/analysis.json")))
}

/// Returns the analyses of the three plateau rounds, oldest first.
pub(crate) fn verify(suite: &mut Suite) -> Result<Vec<String>> {
    let (request, rows, input) = (
        suite.request.clone(),
        suite.rows.clone(),
        suite.input.clone(),
    );
    let mut protocol = request["protocol"].clone();
    protocol["delayScale"] = json!(1);
    let mut history: Vec<String> = Vec::new();
    for index in 0..3 {
        let round = format!("full-fixture-{index}");
        let plan = suite.path(&format!("{round}.json"));
        let folder = suite.path(&round);
        let report = suite.path(&format!("{round}-report.json"));
        suite.json(
            &input,
            &with(
                &request,
                json!({"round": round, "mode": "full", "protocol": protocol}),
            ),
        )?;
        suite.ok(&["plan", "--input", &input, "--out", &plan])?;
        let full_plan = suite.read(&plan)?;
        suite.json(&report, &json!({"round": round, "results": rows, "planDigest": full_plan["digest"], "iterationLatencyMs": 1000}))?;
        let args = analyze(
            &plan,
            &report,
            suite.path(&format!("{round}-state.json")),
            folder.clone(),
            &history,
        );
        suite.ok(&refs(&args))?;
        history.push(format!("{folder}/analysis.json"));
    }
    let plateau = suite.read(&history[2])?;
    same!(plateau["stop"]["recommendation"], "plateau_candidate");
    same!(plateau["complete"], true);
    let bound = |index: usize| {
        plateau["scores"][0]["wilson95"][index]
            .as_f64()
            .unwrap_or(0.0)
    };
    ensure!(
        (bound(0) - 0.7961).abs() < 0.0001,
        "the lower Wilson bound is {}",
        bound(0)
    );
    ensure!(
        (bound(1) - 1.0).abs() < 1e-12,
        "the upper Wilson bound is {}",
        bound(1)
    );
    let last_plan = suite.path("full-fixture-2.json");
    let partial_report = suite.path("partial-report.json");
    let partial_state = suite.path("partial-state.json");
    suite.json(
        &partial_report,
        &json!({
            "round": "full-fixture-2",
            "results": rows[..2],
            "planDigest": suite.read(&last_plan)?["digest"],
            "iterationLatencyMs": 1000,
        }),
    )?;
    suite.ok(&refs(&analyze(
        &last_plan,
        &partial_report,
        partial_state.clone(),
        suite.path("partial"),
        &history[..2],
    )))?;
    same!(
        suite.read(&suite.path("partial/analysis.json"))?["stop"]["recommendation"],
        "await_complete_round"
    );
    let full_report = suite.path("full-fixture-2-report.json");
    suite.ok(&refs(&analyze(
        &last_plan,
        &full_report,
        partial_state.clone(),
        suite.path("resumed"),
        &[],
    )))?;
    same!(
        items(&suite.read(&partial_state)?["completedTasks"])?.len(),
        15
    );
    suite.refused(&refs(&analyze(
        &last_plan,
        &partial_report,
        partial_state,
        suite.path("lost-completion"),
        &[],
    )))?;
    suite.check(
        "complete comparable full rounds establish only a plateau candidate; partial rounds cannot",
    );

    let earlier = &history[..2];
    let stop = |analysis: Value| analysis["stop"]["recommendation"].clone();
    let mut other_image = protocol.clone();
    other_image["environment"] = json!("different-image");
    same!(
        stop(variant(
            suite,
            "incompatible",
            json!({"protocol": other_image}),
            json!({}),
            &[],
            earlier
        )?),
        "continue"
    );
    same!(
        stop(variant(
            suite,
            "no-latency",
            json!({}),
            json!({}),
            &["iterationLatencyMs"],
            earlier
        )?),
        "continue"
    );
    same!(
        stop(variant(
            suite,
            "unattested",
            json!({}),
            json!({}),
            &["planDigest"],
            earlier
        )?),
        "continue"
    );
    let unspecified = variant(
        suite,
        "unspecified-mode",
        json!({}),
        json!({"schemaVersion": 2, "modes": ["unspecified"]}),
        &[],
        earlier,
    )?;
    same!(unspecified["attested"], false);
    let mut thresholds = request["plateau"].clone();
    thresholds["minScoreGain"] = json!(0.5);
    same!(
        stop(variant(
            suite,
            "different-thresholds",
            json!({"plateau": thresholds}),
            json!({}),
            &[],
            earlier
        )?),
        "continue"
    );
    let mut limits = request["limits"].clone();
    limits["maxRounds"] = json!(1);
    same!(
        stop(variant(
            suite,
            "budget",
            json!({"limits": limits}),
            json!({}),
            &[],
            &[]
        )?),
        "stop_budget"
    );
    let mut regressed = rows.clone();
    regressed[0] = with(&rows[0], json!({"score": 0, "outcome": "wrong_result"}));
    same!(
        stop(variant(
            suite,
            "regression",
            json!({}),
            json!({"results": regressed}),
            &[],
            earlier
        )?),
        "review_regressions"
    );
    suite.check("incompatible protocol, missing timings/provenance, budgets and hidden regressions cannot yield plateau");
    Ok(history)
}
