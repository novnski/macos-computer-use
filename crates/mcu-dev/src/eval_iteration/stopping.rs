//! Stopping criteria of the offline iteration controller. A recommendation is advice for the
//! operator. Nothing here stops, starts or contacts anything.
//!
//! `current` is this round's analysis, which the controller built. `history` holds earlier
//! analyses as read from disk. Their members are read as JavaScript reads them, through
//! `loose`, in the order of the frozen controller, so a type error is raised at the same member
//! or not at all.
use super::js::{self, Json};
use super::loose::{self, Sum};
use super::value::{self, Outcome, digest, is, list, number, text};

fn stop(recommendation: &str, reasons: Vec<String>) -> Json {
    value::object(vec![
        ("recommendation", Json::string(recommendation)),
        ("reasons", value::array_of(reasons)),
    ])
}

/// `window.every(...)`: every round of the plateau window is a complete, attested full round of
/// the same protocol, catalogue, task set and thresholds, without alerts or invalid results.
fn eligible(window: &[&Json], current: &Json) -> Outcome<bool> {
    let wanted = current.get("validTasks").map(digest);
    for round in window {
        let same = |key: &str| is(round.get(key), text(current, key));
        if !(is(round.get("mode"), "full")
            && js::truthy(round.get("complete"))
            && js::truthy(round.get("attested"))
            && same("protocolHash")
            && same("catalogHash")
            && same("taskSetHash")
            && same("plateauHash"))
        {
            return Ok(false);
        }
        if loose::length(round.get("traceAlerts"), "round.traceAlerts.length")? != Some(0.0) {
            return Ok(false);
        }
        let Some(tasks) = round.get("validTasks") else {
            return Err(loose::HASH_OF_UNDEFINED.into());
        };
        if Some(digest(tasks)) != wanted || round.get("iterationLatencyMs") == Some(&Json::Null) {
            return Ok(false);
        }
        for score in loose::elements(round.get("scores"), "round.scores.every")? {
            if loose::read(Some(score), "invalid", "score.invalid")? != Some(&Json::Number(0.0)) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// A task that passed in one round of the window and not in the next.
fn lost_a_pass(window: &[&Json]) -> Outcome<bool> {
    for pair in window.windows(2) {
        let earlier = loose::elements(
            pair[0].get("passedTasks"),
            "window[index - 1].passedTasks.some",
        )?;
        for task in earlier {
            let kept = loose::includes(
                pair[1].get("passedTasks"),
                task,
                "round.passedTasks.includes",
            )?;
            if !kept {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// No family's valid rate rose by more than `minScoreGain` over the first round of the window.
/// The window is eligible here, so every `scores` is a list of objects.
fn score_flat(window: &[&Json], plateau: &Json) -> bool {
    let gain = number(plateau, "minScoreGain");
    list(window[0], "scores")
        .iter()
        .enumerate()
        .all(|(at, first)| {
            first.get("validRate") != Some(&Json::Null)
                && window.iter().enumerate().all(|(round_at, round)| {
                    // In the first round the search can return `first` itself.
                    let itself = |index: usize| round_at == 0 && index == at;
                    list(round, "scores")
                        .iter()
                        .enumerate()
                        .find(|(index, item)| {
                            loose::strict(item.get("family"), first.get("family"), itself(*index))
                        })
                        .is_some_and(|(index, now)| {
                            now.get("validRate").is_some_and(|rate| *rate != Json::Null)
                                && loose::strict(
                                    now.get("valid"),
                                    first.get("valid"),
                                    itself(index),
                                )
                                && js::number(now.get("validRate"))
                                    - js::number(first.get("validRate"))
                                    <= gain
                        })
                })
        })
}

/// No round of the window was faster than an earlier one by more than `minLatencyGain`.
fn latency_flat(window: &[&Json], plateau: &Json) -> bool {
    let gain = number(plateau, "minLatencyGain");
    let latency = |round: &Json| js::number(round.get("iterationLatencyMs"));
    window.iter().enumerate().all(|(at, round)| {
        window[..at]
            .iter()
            .all(|earlier| (latency(earlier) - latency(round)) / latency(earlier) <= gain)
    })
}

/// `stopping`: the first rule that applies, in this order: runner or infrastructure alerts,
/// invalid results, budgets, regressions, an incomplete round, then a plateau over the last
/// `plateau.rounds` comparable full rounds. `history` holds the earlier rounds, oldest first.
pub fn decide(plan: &Json, current: &Json, history: &[Json]) -> Outcome<Json> {
    let rounds: Vec<&Json> = history.iter().chain([current]).collect();
    if !list(current, "traceAlerts").is_empty() {
        return Ok(stop("stop_for_infrastructure", vec![
            "Correlated runner/infrastructure terminal, stall or ingestion-loss evidence requires inspection. Observe the relevant live job and stop it explicitly if needed; pending or nonterminal evidence does not create a completed task result or invalidate its score.".into(),
        ]));
    }
    if list(current, "scores")
        .iter()
        .any(|score| number(score, "invalid") > 0.0)
    {
        return Ok(stop("stop_for_infrastructure", vec![
            "Runner/infrastructure results invalidate part of this round; inspect and stop the live job explicitly before another round.".into(),
        ]));
    }
    let limits = plan.get("limits").cloned().unwrap_or(Json::Null);
    let total = |key: &str| {
        rounds
            .iter()
            .fold(Sum::Number(0.0), |sum, round| sum.add(round.get(key)))
            .number()
    };
    if rounds.len() as f64 >= number(&limits, "maxRounds")
        || total("costUsd") >= number(&limits, "maxCostUsd")
        || total("elapsedMs") >= number(&limits, "maxElapsedMs")
    {
        return Ok(stop(
            "stop_budget",
            vec!["A configured round, spend or elapsed-time budget was reached.".into()],
        ));
    }
    let regressed = current
        .get("comparison")
        .map_or(0, |comparison| list(comparison, "regressed").len());
    if regressed > 0 {
        return Ok(stop(
            "review_regressions",
            vec!["Previously passing paired tasks now fail; inspect before continuing.".into()],
        ));
    }
    if current.get("complete") != Some(&Json::Bool(true)) {
        return Ok(stop(
            "await_complete_round",
            vec![format!(
                "{} planned tasks have no result; resume using an explicit live command after observing state.",
                list(current, "missingTasks").len()
            )],
        ));
    }
    let plateau = plan.get("plateau").cloned().unwrap_or(Json::Null);
    let wanted = number(&plateau, "rounds");
    let window = &rounds[rounds.len().saturating_sub(wanted as usize)..];
    if window.len() as f64 == wanted && eligible(window, current)? {
        if lost_a_pass(window)? {
            return Ok(stop("review_regressions", vec![
                "A passing task regressed within the comparable full-round window; review it before considering plateau.".into(),
            ]));
        }
        if score_flat(window, &plateau) && latency_flat(window, &plateau) {
            return Ok(stop("plateau_candidate", vec![
                format!(
                    "{} complete comparable full rounds have no score or iteration-latency improvement above the configured thresholds.",
                    js::number_text(window.len() as f64)
                ),
                "This is a stopping candidate for operator review, not statistical proof. Final dashboard, explicit clean lab shutdown, key deletion/revocation and session cleanup remain live duties.".into(),
            ]));
        }
    }
    Ok(stop("continue", vec![
        "No stopping condition established; the next live action remains an explicit operator decision.".into(),
    ]))
}
