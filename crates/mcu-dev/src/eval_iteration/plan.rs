//! Requests, plans, reports and normalized traces of the offline iteration controller. The
//! checks run in the frozen order, so the first rule that fails names the error.
use super::js::{self, Json};
use super::value::{
    self, Outcome, digest, has, hex64, integer, is, is_record, list, need, nonempty, positive,
    ratio, strings, task_key, text, unique, unique_strings,
};

pub const LAYERS: [&str; 4] = ["infrastructure", "runner", "product", "model"];

/// A row that runner or infrastructure trouble makes unusable for scores and pairing.
pub fn invalid_report_row(row: &Json) -> bool {
    is(row.get("outcome"), "infrastructure")
        || is(row.get("status"), "infrastructure")
        || is(row.get("classification"), "runner")
        || is(row.get("classification"), "infrastructure")
}

fn non_negative(value: Option<&Json>) -> bool {
    value::finite(value).is_some_and(|number| number >= 0.0)
}

pub fn validate_report(value: &Json) -> Outcome<()> {
    need(
        is_record(Some(value))
            && nonempty(value.get("round"))
            && matches!(value.get("results"), Some(Json::Array(_))),
        "report requires round and results",
    )?;
    let mut keys: Vec<String> = Vec::new();
    for row in list(value, "results") {
        need(
            is_record(Some(row))
                && ["family", "task", "outcome", "status", "episode"]
                    .iter()
                    .all(|key| nonempty(row.get(key)))
                && ratio(row.get("score")),
            "invalid report row",
        )?;
        need(
            row.get("costUsd").is_none() || non_negative(row.get("costUsd")),
            "invalid report cost",
        )?;
        need(
            matches!(row.get("instruction"), None | Some(Json::String(_))),
            "invalid instruction",
        )?;
        need(
            match row.get("errors") {
                None => true,
                Some(Json::Object(counts)) => counts
                    .iter()
                    .all(|(_, count)| integer(Some(count)) && non_negative(Some(count))),
                Some(_) => false,
            },
            "invalid report error counts",
        )?;
        need(
            row.get("classification").is_none_or(|kind| {
                let kind = js::string(kind);
                LAYERS.contains(&kind.as_str()) || kind == "needs_review" || kind == "passed"
            }),
            "invalid report classification",
        )?;
        need(
            is(row.get("outcome"), "passed") == (value::number(row, "score") >= 1.0),
            "report pass must mean score >= 1",
        )?;
        let key = task_key(row);
        need(!has(&keys, &key), &format!("duplicate task result: {key}"))?;
        keys.push(key);
    }
    need(
        value.get("iterationLatencyMs").is_none() || positive(value.get("iterationLatencyMs")),
        "invalid iterationLatencyMs",
    )?;
    need(
        matches!(value.get("planDigest"), None | Some(Json::String(_))),
        "invalid report planDigest",
    )?;
    need(
        match value.get("modes") {
            None => true,
            Some(Json::Array(modes)) => {
                !modes.is_empty()
                    && modes
                        .iter()
                        .all(|mode| matches!(mode.as_str(), Some("smoke" | "full" | "unspecified")))
            }
            Some(_) => false,
        },
        "invalid report modes",
    )
}

fn round_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|first| first.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn full_sha(value: Option<&Json>) -> bool {
    value.and_then(Json::as_str).is_some_and(|commit| {
        (40..=64).contains(&commit.len())
            && commit
                .bytes()
                .all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9'))
    })
}

/// `makePlan`: validates a request and selects its tasks. `previous` is a validated report with
/// the reference to its exact bytes. The catalogue is ordered as `localeCompare` orders it.
pub fn make_plan(
    request: &Json,
    previous: Option<(&Json, &Json)>,
    collator: &js::Collator,
) -> Outcome<Json> {
    need(is_record(Some(request)), "request must be an object")?;
    need(
        nonempty(request.get("round")) && round_name(text(request, "round")),
        "invalid round name",
    )?;
    let mode = text(request, "mode");
    need(
        matches!(
            request.get("mode").and_then(Json::as_str),
            Some("smoke" | "full")
        ),
        "mode must be smoke or full",
    )?;
    need(
        full_sha(request.get("commit")),
        "commit must be an immutable full SHA",
    )?;
    let protocol = request.get("protocol");
    need(
        is_record(protocol)
            && protocol.is_some_and(|protocol| {
                nonempty(protocol.get("model"))
                    && nonempty(protocol.get("environment"))
                    && positive(protocol.get("delayScale"))
            }),
        "protocol requires model, environment and positive delayScale",
    )?;
    let protocol = protocol.cloned().unwrap_or(Json::Null);
    need(
        mode != "full" || value::number(&protocol, "delayScale") == 1.0,
        "full rounds require delayScale 1",
    )?;
    need(
        matches!(request.get("catalog"), Some(Json::Array(catalog)) if !catalog.is_empty()),
        "catalog cannot be empty",
    )?;
    let mut seen: Vec<String> = Vec::new();
    for task in list(request, "catalog") {
        need(
            is_record(Some(task))
                && nonempty(task.get("family"))
                && nonempty(task.get("task"))
                && !text(task, "family").contains('/')
                && !text(task, "task").contains('/')
                && nonempty(task.get("verificationSuite")),
            "invalid catalog task",
        )?;
        let key = task_key(task);
        need(!has(&seen, &key), &format!("duplicate catalog task: {key}"))?;
        seen.push(key);
    }
    need(
        match request.get("targets") {
            None => true,
            Some(Json::Array(targets)) => targets
                .iter()
                .all(|key| key.as_str().is_some_and(|key| has(&seen, key))),
            Some(_) => false,
        },
        "target is absent from catalog",
    )?;
    let canary_limit = request.get("canaries");
    need(
        canary_limit.is_none()
            || (integer(canary_limit)
                && (0.0..=10.0).contains(&value::number(request, "canaries"))),
        "canaries must be an integer in [0,10]",
    )?;
    let limits = request.get("limits");
    need(
        is_record(limits)
            && limits.is_some_and(|limits| {
                integer(limits.get("maxRounds"))
                    && positive(limits.get("maxRounds"))
                    && positive(limits.get("maxCostUsd"))
                    && positive(limits.get("maxElapsedMs"))
            }),
        "limits require positive maxRounds, maxCostUsd and maxElapsedMs",
    )?;
    let plateau = request.get("plateau");
    need(
        is_record(plateau)
            && plateau.is_some_and(|plateau| {
                integer(plateau.get("rounds"))
                    && value::number(plateau, "rounds") >= 3.0
                    && ratio(plateau.get("minScoreGain"))
                    && ratio(plateau.get("minLatencyGain"))
            }),
        "plateau requires at least 3 rounds and gain ratios in [0,1]",
    )?;
    need(
        match request.get("commands") {
            None => true,
            Some(Json::Array(commands)) => commands.iter().all(|command| {
                is_record(Some(command))
                    && nonempty(command.get("name"))
                    && matches!(command.get("argv"), Some(Json::Array(argv))
                        if !argv.is_empty() && argv.iter().all(|word| nonempty(Some(word))))
            }),
            Some(_) => false,
        },
        "commands require name and nonempty argv",
    )?;

    let targets = unique_strings(strings(request, "targets"));
    let prior_rows = previous.map_or(&[][..], |(report, _)| list(report, "results"));
    let candidates = unique_strings(
        prior_rows
            .iter()
            .filter(|row| {
                is(row.get("outcome"), "passed")
                    && !invalid_report_row(row)
                    && has(&seen, &task_key(row))
                    && !has(&targets, &task_key(row))
            })
            .map(task_key),
    );
    let canaries: Vec<String> = if mode == "smoke" {
        let wanted = match canary_limit {
            Some(_) => value::number(request, "canaries") as usize,
            None => 10,
        };
        candidates.into_iter().take(wanted).collect()
    } else {
        Vec::new()
    };
    let tasks = if mode == "full" {
        let mut all = seen.clone();
        value::sort_strings(&mut all);
        all
    } else {
        unique_strings(targets.iter().chain(&canaries).cloned())
    };
    need(
        !tasks.is_empty(),
        "smoke needs targets or prior-pass canaries",
    )?;
    let mut catalog: Vec<Json> = list(request, "catalog").to_vec();
    catalog.sort_by(|left, right| collator.compare(&task_key(left), &task_key(right)));
    let catalog = Json::Array(catalog);
    let commands: Vec<Json> = list(request, "commands")
        .iter()
        .map(|command| {
            let mut command = command.clone();
            value::set(&mut command, "execution", Json::string("manual-only"));
            command
        })
        .collect();
    let member = |key: &str| request.get(key).cloned().unwrap_or(Json::Null);
    let (protocol_hash, catalog_hash) = (digest(&protocol), digest(&catalog));
    let mut entries = vec![
        ("schemaVersion", Json::Number(1.0)),
        ("round", member("round")),
        ("mode", member("mode")),
        ("commit", member("commit")),
        ("protocol", protocol),
        ("protocolHash", Json::String(protocol_hash)),
        ("catalog", catalog),
        ("catalogHash", Json::String(catalog_hash)),
        ("tasks", value::array_of(tasks)),
        ("targetTasks", value::array_of(targets)),
        ("canaryTasks", value::array_of(canaries)),
        ("limits", member("limits")),
        ("plateau", member("plateau")),
    ];
    if let Some((_, reference)) = previous {
        entries.push(("previous", reference.clone()));
    }
    entries.push(("commands", Json::Array(commands)));
    let mut plan = value::object(entries);
    let own = digest(&plan);
    value::set(&mut plan, "digest", Json::String(own));
    Ok(plan)
}

/// `validatePlan`: the digest covers the plan as written, and the plan must be one that
/// `makePlan` could have produced from its own catalogue, tasks and commands.
pub fn validate_plan(plan: &Json, collator: &js::Collator) -> Outcome<()> {
    need(
        is_record(Some(plan))
            && plan.get("schemaVersion") == Some(&Json::Number(1.0))
            && matches!(plan.get("digest"), Some(Json::String(_))),
        "invalid plan",
    )?;
    need(
        value::digest_without(plan) == text(plan, "digest"),
        "plan digest mismatch: never edit an existing plan",
    )?;
    // `{ ...value, targets: value.tasks, canaries: 0 }`
    let mut request = plan.clone();
    match plan.get("tasks") {
        Some(tasks) => value::set(&mut request, "targets", tasks.clone()),
        None => request = value::without(&request, "targets"),
    }
    value::set(&mut request, "canaries", Json::Number(0.0));
    let rebuilt = make_plan(&request, None, collator)?;
    let tasks = list(plan, "tasks");
    let rebuilt_tasks = list(&rebuilt, "tasks");
    need(
        rebuilt.get("protocolHash") == plan.get("protocolHash")
            && rebuilt.get("catalogHash") == plan.get("catalogHash")
            && matches!(plan.get("tasks"), Some(Json::Array(_)))
            && !tasks.is_empty()
            && unique(tasks).len() == tasks.len()
            && tasks.iter().all(|key| value::includes(rebuilt_tasks, key)),
        "invalid planned tasks or protocol",
    )?;
    let (targets, canaries) = (list(plan, "targetTasks"), list(plan, "canaryTasks"));
    let selections_hold = matches!(plan.get("targetTasks"), Some(Json::Array(_)))
        && matches!(plan.get("canaryTasks"), Some(Json::Array(_)))
        && canaries.len() <= 10
        && [targets, canaries].iter().all(|selection| {
            unique(selection).len() == selection.len()
                && selection
                    .iter()
                    .all(|key| key.as_str().is_some() && value::includes(tasks, key))
        })
        && canaries.iter().all(|key| !value::includes(targets, key))
        && if is(plan.get("mode"), "full") {
            canaries.is_empty()
        } else {
            let selected: Vec<Json> = targets.iter().chain(canaries).cloned().collect();
            digest(&Json::Array(unique(&selected))) == digest(&Json::Array(unique(tasks)))
        };
    if selections_hold {
        // The frozen controller hashes `value.commands` here and fails inside the hash when the
        // member is absent. That wording belongs to the runtime.
        let Some(commands) = plan.get("commands") else {
            return Err("The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received undefined".into());
        };
        need(
            digest(rebuilt.get("commands").unwrap_or(&Json::Null)) == digest(commands),
            "invalid target/canary selection or command execution policy",
        )?;
    } else {
        return Err("invalid target/canary selection or command execution policy".into());
    }
    need(
        plan.get("previous").is_none_or(|previous| {
            is_record(Some(previous))
                && nonempty(previous.get("path"))
                && hex64(previous.get("sha256"))
        }),
        "invalid previous report reference",
    )?;
    need(
        canaries.is_empty() || plan.get("previous").is_some(),
        "canaries require a pinned previous report",
    )?;
    if is(plan.get("mode"), "full") {
        need(
            digest(&Json::Array(tasks.to_vec())) == digest(&Json::Array(rebuilt_tasks.to_vec())),
            "full plan must contain the complete catalog",
        )?;
    }
    Ok(())
}

/// `validateTraces`: keeps only the metadata contract. Any other member of a trace row is
/// dropped, so an adapter's payload never reaches an artifact.
pub fn validate_traces(rows: &[Json]) -> Outcome<Vec<Json>> {
    let mut traces = Vec::new();
    for row in rows {
        need(
            is_record(Some(row))
                && nonempty(row.get("family"))
                && nonempty(row.get("task"))
                && nonempty(row.get("requestId"))
                && row
                    .get("layer")
                    .and_then(Json::as_str)
                    .is_some_and(|layer| LAYERS.contains(&layer))
                && nonempty(row.get("phase"))
                && nonempty(row.get("code"))
                && nonempty(row.get("artifact"))
                && matches!(
                    row.get("status").and_then(Json::as_str),
                    Some("ok" | "error")
                )
                && matches!(row.get("terminal"), Some(Json::Bool(_))),
            "invalid normalized trace (task/family/requestId/layer/phase/code/status/terminal/artifact required)",
        )?;
        need(
            row.get("durationMs").is_none() || non_negative(row.get("durationMs")),
            "invalid trace duration",
        )?;
        need(
            matches!(row.get("expected"), None | Some(Json::String(_))),
            "invalid trace expected state",
        )?;
        let mut entries = Vec::new();
        for key in [
            "family",
            "task",
            "requestId",
            "layer",
            "phase",
            "code",
            "status",
            "terminal",
            "artifact",
            "expected",
            "durationMs",
        ] {
            if let Some(member) = row.get(key) {
                entries.push((key, member.clone()));
            }
        }
        traces.push(value::object(entries));
    }
    Ok(traces)
}
