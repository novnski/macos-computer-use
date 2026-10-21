// Offline analysis, stopping criteria and resumable watcher parsing.
import {
  type Analysis,
  type CatalogTask,
  type Comparison,
  digest,
  hash,
  layers,
  type Plan,
  type Report,
  type Row,
  requireValue,
  type Score,
  type State,
  type Trace,
  type Triage,
  taskKey,
  unique,
  type WatchEvent,
} from "./iteration-plan.js";

export * from "./iteration-plan.js";

function triage(row: Row, catalog: CatalogTask[], traces: Trace[]): Triage {
  const evidence = traces.filter((trace) => taskKey(trace) === taskKey(row));
  const terminal = evidence.filter(
    (trace) => trace.terminal && trace.status === "error",
  );
  // A causal chain across domains needs human review, rather than arbitrary precedence.
  const causes = unique(terminal.map((trace) => trace.layer));
  const cause = causes.length === 1 ? terminal[0] : undefined;
  return {
    task: taskKey(row),
    episode: row.episode,
    classification: cause?.layer ?? "needs_review",
    confidence: cause ? "high" : "low",
    phase: cause?.phase ?? "unknown",
    code: cause?.code ?? "unattributed",
    reason: cause
      ? `terminal ${cause.layer} evidence correlated to request ${cause.requestId}`
      : causes.length > 1
        ? "terminal evidence conflicts across layers; inspect causal chain"
        : "no terminal correlated evidence; tool errors or a failed grader alone do not establish cause",
    observed: `${row.outcome} / ${row.status} / score ${row.score}; tool errors: ${
      Object.entries(row.errors ?? {})
        .map(([code, count]) => `${code} x${count}`)
        .join(", ") || "none recorded"
    }`,
    expected:
      cause?.expected ||
      row.instruction ||
      "Inspect task instruction and grader to define expected state",
    verificationSuite:
      catalog.find((task) => taskKey(task) === taskKey(row))
        ?.verificationSuite ?? "unassigned",
    evidence,
  };
}

function wilson(passed: number, count: number): [number, number] | null {
  if (!count) return null;
  const z = 1.96;
  const rate = passed / count;
  const denominator = 1 + (z * z) / count;
  const center = (rate + (z * z) / (2 * count)) / denominator;
  const margin =
    (z *
      Math.sqrt((rate * (1 - rate)) / count + (z * z) / (4 * count * count))) /
    denominator;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}
const isPassed = (row: Row) => row.outcome === "passed";
const isUnreachable = (row: Row) => row.outcome === "unreachable";

export function analyze(
  plan: Plan,
  report: Report,
  traces: Trace[],
  previous: Report | undefined,
  history: Analysis[],
  sources: Analysis["sources"],
  elapsedMs: number,
): Analysis {
  requireValue(
    report.round === plan.round,
    `report round ${report.round} does not match ${plan.round}`,
  );
  requireValue(
    report.planDigest === undefined || report.planDigest === plan.digest,
    "report planDigest mismatch",
  );
  requireValue(
    report.results.every((row) => plan.tasks.includes(taskKey(row))),
    "report contains an unplanned task",
  );
  const reported = new Set(report.results.map(taskKey));
  requireValue(
    traces.every((trace) => reported.has(taskKey(trace))),
    "trace does not correlate to a report task",
  );
  requireValue(
    history.every(
      (item) =>
        item.schemaVersion === 1 &&
        item.digest === digestWithout(item) &&
        item.planDigest !== plan.digest,
    ),
    "history digest mismatch or current round included in history",
  );
  requireValue(
    new Set(history.map((item) => item.planDigest)).size === history.length &&
      new Set(history.map((item) => item.round)).size === history.length,
    "duplicate history round",
  );
  const failed = report.results.filter(
    (row) => !isPassed(row) && !isUnreachable(row),
  );
  const triaged = failed
    .map((row) => triage(row, plan.catalog, traces))
    .sort((a, b) => a.task.localeCompare(b.task));
  const invalid = new Set(
    triaged
      .filter(
        (row) =>
          row.classification === "infrastructure" ||
          row.classification === "runner" ||
          row.evidence.some(
            (trace) =>
              trace.terminal &&
              trace.status === "error" &&
              (trace.layer === "infrastructure" || trace.layer === "runner"),
          ),
      )
      .map((row) => row.task),
  );
  // Legacy infrastructure outcomes remain invalid even without detailed trace attribution.
  for (const row of report.results)
    if (row.outcome === "infrastructure" || row.status === "infrastructure")
      invalid.add(taskKey(row));
  const scores = unique(plan.catalog.map((task) => task.family))
    .filter((family) => plan.tasks.some((key) => key.startsWith(`${family}/`)))
    .map((family): Score => {
      const rows = report.results.filter((row) => row.family === family);
      const planned = plan.tasks.filter((key) =>
        key.startsWith(`${family}/`),
      ).length;
      const passed = rows.filter(isPassed).length;
      const validPassed = rows.filter(
        (row) => isPassed(row) && !invalid.has(taskKey(row)),
      ).length;
      const unreachable = rows.filter(isUnreachable).length;
      const bad = rows.filter(
        (row) => invalid.has(taskKey(row)) && !isUnreachable(row),
      ).length;
      const valid = rows.length - unreachable - bad;
      return {
        family,
        planned,
        observed: rows.length,
        missing: planned - rows.length,
        passed,
        validPassed,
        unreachable,
        invalid: bad,
        reachable: rows.length - unreachable,
        valid,
        rawRate: rows.length ? passed / rows.length : null,
        validRate: valid ? validPassed / valid : null,
        wilson95: wilson(validPassed, valid),
      };
    });
  const before = new Map(previous?.results.map((row) => [taskKey(row), row]));
  const baseline = history.find(
    (item) => item.sources.report.sha256 === sources.previous?.sha256,
  );
  const paired = report.results.filter(
    (row) =>
      before.has(taskKey(row)) &&
      !invalid.has(taskKey(row)) &&
      !isUnreachable(row) &&
      !isUnreachable(before.get(taskKey(row)) as Row) &&
      before.get(taskKey(row))?.outcome !== "infrastructure" &&
      before.get(taskKey(row))?.status !== "infrastructure" &&
      (!baseline || baseline.validTasks.includes(taskKey(row))),
  );
  const comparable =
    !!baseline &&
    baseline.protocolHash === plan.protocolHash &&
    baseline.mode === plan.mode &&
    baseline.attested &&
    report.planDigest === plan.digest;
  const comparison: Comparison = {
    comparable,
    paired: paired.length,
    fixed: paired
      .filter(
        (row) => isPassed(row) && !isPassed(before.get(taskKey(row)) as Row),
      )
      .map(taskKey)
      .sort(),
    regressed: paired
      .filter(
        (row) => !isPassed(row) && isPassed(before.get(taskKey(row)) as Row),
      )
      .map(taskKey)
      .sort(),
    missingNow: [...before.keys()]
      .filter((key) => plan.tasks.includes(key) && !reported.has(key))
      .sort(),
    added: report.results
      .filter((row) => !before.has(taskKey(row)))
      .map(taskKey)
      .sort(),
  };
  const issues = new Map<string, Analysis["issues"][number]>();
  for (const row of triaged) {
    const group = `${row.classification}/${row.phase}/${row.code}`;
    const issue = issues.get(group) ?? {
      id: digest(group).slice(0, 12),
      classification: row.classification,
      phase: row.phase,
      code: row.code,
      confidence: row.confidence,
      tasks: [],
      expected: [],
      verificationSuites: [],
      evidence: [],
    };
    issue.tasks.push(row.task);
    issue.expected = unique([...issue.expected, row.expected]);
    issue.verificationSuites = unique([
      ...issue.verificationSuites,
      row.verificationSuite,
    ]);
    issue.evidence.push({
      task: row.task,
      episode: row.episode,
      observed: row.observed,
      requestIds: unique(row.evidence.map((trace) => trace.requestId)),
      artifacts: unique(row.evidence.map((trace) => trace.artifact)),
    });
    issues.set(group, issue);
  }
  const missingTasks = plan.tasks.filter((key) => !reported.has(key));
  const warnings = [
    "Confidence intervals describe this selected task set; they are not proof of generalization or statistical equivalence.",
    "Trace attribution is evidence supplied by the caller and remains subject to causal review.",
  ];
  if (plan.mode === "smoke")
    warnings.push(
      "Smoke uses selected tasks and shortened delays; do not publish it as a full benchmark score.",
    );
  if (!report.planDigest)
    warnings.push(
      "Legacy report has no plan digest: runtime/build provenance is unverified and plateau is disabled.",
    );
  if (report.results.some((row) => row.costUsd === undefined))
    warnings.push(
      "Some rows have no cost measurement: reported spend is partial and the spend budget cannot be fully assessed.",
    );
  if (elapsedMs === 0)
    warnings.push(
      "No positive elapsed measurement was supplied; the elapsed budget cannot account for this round.",
    );
  if (previous && !comparable)
    warnings.push(
      "Prior report comparison is descriptive only: matching protocol and plan provenance were not established.",
    );
  const base = {
    schemaVersion: 1 as const,
    planDigest: plan.digest,
    round: plan.round,
    mode: plan.mode,
    commit: plan.commit,
    protocolHash: plan.protocolHash,
    catalogHash: plan.catalogHash,
    taskSetHash: digest(plan.tasks),
    sources,
    attested: report.planDigest === plan.digest,
    complete: missingTasks.length === 0,
    completedTasks: [...reported].sort(),
    validTasks: report.results
      .filter((row) => !isUnreachable(row) && !invalid.has(taskKey(row)))
      .map(taskKey)
      .sort(),
    passedTasks: report.results
      .filter((row) => isPassed(row) && !invalid.has(taskKey(row)))
      .map(taskKey)
      .sort(),
    missingTasks,
    costUsd: report.results.reduce((sum, row) => sum + (row.costUsd ?? 0), 0),
    iterationLatencyMs: report.iterationLatencyMs ?? null,
    elapsedMs,
    scores,
    comparison,
    triage: triaged,
    issues: [...issues.values()],
    warnings,
  };
  const stop = stopping(
    plan,
    { ...base, digest: "", stop: { recommendation: "continue", reasons: [] } },
    history,
  );
  const result = { ...base, stop };
  return { ...result, digest: digest(result) };
}

export function digestWithout(value: { digest: string }): string {
  const { digest: _digest, ...body } = value;
  return digest(body);
}

function stopping(
  plan: Plan,
  current: Analysis,
  history: Analysis[],
): Analysis["stop"] {
  const rounds = [...history, current];
  if (current.scores.some((score) => score.invalid > 0))
    return {
      recommendation: "stop_for_infrastructure",
      reasons: [
        "Runner/infrastructure results invalidate part of this round; inspect and stop the live job explicitly before another round.",
      ],
    };
  if (
    rounds.length >= plan.limits.maxRounds ||
    rounds.reduce((sum, round) => sum + round.costUsd, 0) >=
      plan.limits.maxCostUsd ||
    rounds.reduce((sum, round) => sum + round.elapsedMs, 0) >=
      plan.limits.maxElapsedMs
  )
    return {
      recommendation: "stop_budget",
      reasons: [
        "A configured round, spend or elapsed-time budget was reached.",
      ],
    };
  if (current.comparison.regressed.length)
    return {
      recommendation: "review_regressions",
      reasons: [
        "Previously passing paired tasks now fail; inspect before continuing.",
      ],
    };
  if (!current.complete)
    return {
      recommendation: "await_complete_round",
      reasons: [
        `${current.missingTasks.length} planned tasks have no result; resume using an explicit live command after observing state.`,
      ],
    };
  const window = rounds.slice(-plan.plateau.rounds);
  const eligible =
    window.length === plan.plateau.rounds &&
    window.every(
      (round) =>
        round.mode === "full" &&
        round.complete &&
        round.attested &&
        round.protocolHash === current.protocolHash &&
        round.catalogHash === current.catalogHash &&
        round.taskSetHash === current.taskSetHash &&
        digest(round.validTasks) === digest(current.validTasks) &&
        round.iterationLatencyMs !== null &&
        round.scores.every((score) => score.invalid === 0),
    );
  if (eligible) {
    const first = window[0];
    if (
      window.some(
        (round, index) =>
          index > 0 &&
          window[index - 1].passedTasks.some(
            (task) => !round.passedTasks.includes(task),
          ),
      )
    )
      return {
        recommendation: "review_regressions",
        reasons: [
          "A passing task regressed within the comparable full-round window; review it before considering plateau.",
        ],
      };
    const scoreFlat = first.scores.every(
      (score) =>
        score.validRate !== null &&
        window.every((round) => {
          const now = round.scores.find((item) => item.family === score.family);
          return (
            now?.validRate !== null &&
            now?.validRate !== undefined &&
            now.valid === score.valid &&
            now.validRate - (score.validRate as number) <=
              plan.plateau.minScoreGain
          );
        }),
    );
    const latency = first.iterationLatencyMs as number;
    const latencyFlat = window.every(
      (round) =>
        (latency - (round.iterationLatencyMs as number)) / latency <=
        plan.plateau.minLatencyGain,
    );
    if (scoreFlat && latencyFlat)
      return {
        recommendation: "plateau_candidate",
        reasons: [
          `${window.length} complete comparable full rounds have no score or iteration-latency improvement above the configured thresholds.`,
          "This is a stopping candidate for operator review, not statistical proof. Final dashboard, explicit clean lab shutdown, key deletion/revocation and session cleanup remain live duties.",
        ],
      };
  }
  return {
    recommendation: "continue",
    reasons: [
      "No stopping condition established; the next live action remains an explicit operator decision.",
    ],
  };
}

export function newState(plan: Plan): State {
  return {
    schemaVersion: 1,
    planDigest: plan.digest,
    completedTasks: [],
    status: "planned",
    attention: false,
    cursors: {},
    events: [],
  };
}

export function parseEvents(
  state: State,
  source: string,
  text: string,
): WatchEvent[] {
  const prior = state.cursors[source] ?? { bytes: 0, sha256: hash("") };
  const bytes = Buffer.from(text);
  requireValue(
    prior.bytes <= bytes.length &&
      hash(bytes.subarray(0, prior.bytes).toString()) === prior.sha256,
    "watcher log was truncated or rewritten; use a new log path or a new state after inspection",
  );
  const tail = bytes.subarray(prior.bytes);
  const last = tail.lastIndexOf(10);
  if (last < 0) return [];
  const complete = tail.subarray(0, last + 1).toString();
  const events: WatchEvent[] = [];
  let offset = prior.bytes;
  for (const line of complete.split(/(?<=\n)/)) {
    const match =
      /^EVENT (progress|problem|runner exited|stalled|heartbeat):\s*(.*)\r?\n$/.exec(
        line,
      );
    if (match) {
      const kind = match[1].replace(" ", "_") as WatchEvent["kind"];
      const event = {
        id: digest({ source, offset, line }),
        source,
        offset,
        kind,
        detail: match[2].slice(0, 1000),
        shouldStop: kind === "problem" || kind === "stalled",
      };
      events.push(event);
      state.events.push(event);
      if (event.shouldStop) state.attention = true;
    }
    offset += Buffer.byteLength(line);
  }
  state.cursors[source] = {
    bytes: offset,
    sha256: hash(bytes.subarray(0, offset).toString()),
  };
  return events;
}

const markdownText = (value: string) =>
  value.replace(/[\r\n|]/g, " ").replace(/`/g, "'");
const percent = (value: number | null) =>
  value === null ? "unavailable" : `${(value * 100).toFixed(1)}%`;
export function dashboard(result: Analysis): string {
  return [
    `# Benchmark iteration ${markdownText(result.round)}`,
    "",
    `Commit: ${result.commit}. Mode: ${result.mode}. Plan: ${result.planDigest}.`,
    "",
    `Decision: **${result.stop.recommendation}**. ${result.stop.reasons.join(" ")}`,
    "",
    "| Suite | Observed/planned | Passed | Invalid | Unreachable | Raw score | Valid score | Wilson 95% |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...result.scores.map(
      (row) =>
        `| ${markdownText(row.family)} | ${row.observed}/${row.planned} | ${row.passed} | ${row.invalid} | ${row.unreachable} | ${percent(row.rawRate)} | ${percent(row.validRate)} | ${row.wilson95?.map(percent).join(" to ") ?? "unavailable"} |`,
    ),
    "",
    `Paired valid tasks: ${result.comparison.paired}; newly passing: ${result.comparison.fixed.length}; newly failing: ${result.comparison.regressed.length}; comparable protocol: ${result.comparison.comparable}.`,
    `Spend: $${result.costUsd.toFixed(4)}. Iteration latency: ${result.iterationLatencyMs ?? "unavailable"} ms. Missing tasks: ${result.missingTasks.length}.`,
    "",
    "| Failure classification | Tasks | High confidence |",
    "| --- | ---: | ---: |",
    ...[...layers, "needs_review"].map(
      (classification) =>
        `| ${classification} | ${result.triage.filter((row) => row.classification === classification).length} | ${result.triage.filter((row) => row.classification === classification && row.confidence === "high").length} |`,
    ),
    "",
    ...result.warnings.map((warning) => `- ${warning}`),
    "",
    "Issue batches are drafts in issues.json and issues.md. This controller never runs a lab command, sends a message, merges, stops a VM or handles a credential.",
    "",
  ].join("\n");
}
export function issueMarkdown(result: Analysis): string {
  return [
    `# Issue batch ${markdownText(result.round)} (UNSENT)`,
    "",
    ...result.issues.flatMap((issue) => [
      `## ${issue.id}: ${issue.classification} / ${markdownText(issue.code)}`,
      "",
      `Confidence: ${issue.confidence}. Phase: ${markdownText(issue.phase)}. Tasks: ${issue.tasks.map(markdownText).join(", ")}.`,
      `Expected: ${issue.expected.map(markdownText).join("; ")}.`,
      `Matching E2E suites: ${issue.verificationSuites.map(markdownText).join(", ")}.`,
      ...issue.evidence.map(
        (entry) =>
          `- ${markdownText(entry.task)}: ${markdownText(entry.observed)}; ${markdownText(entry.episode)}; requests ${entry.requestIds.map(markdownText).join(", ") || "unavailable"}; traces ${entry.artifacts.map(markdownText).join(", ") || "unavailable"}`,
      ),
      "",
    ]),
  ].join("\n");
}
