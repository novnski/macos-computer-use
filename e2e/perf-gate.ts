// Performance gate for e2e/bench.ts results (docs/features/evaluation.md, "Performance gate").
// Compares a candidate bench result with a baseline and lists every budget check; any breach fails.

// The flag the product puts before results that carry app content, kept here as a literal.
const dataFlag = "[untrusted data]";

type Profile = "claudeCode" | "codex" | "executor";
const profiles: Profile[] = ["claudeCode", "codex", "executor"];
const profileLabels: Record<Profile, string> = {
  claudeCode: "Claude Code",
  codex: "Codex",
  executor: "Executor",
};
type Sample = {
  scenario: string;
  iteration: number;
  warmup: boolean;
  ok: boolean;
  wallMs: number;
  structuredBytes: number;
  tokens: { content: number };
  visible?: Record<Profile, { tokens: number }>;
};
type Task = {
  mode: string;
  warmup: boolean;
  wallMs: number;
  passed: boolean;
};
export type BenchResult = {
  label: string;
  startedAt: string;
  repeat: number;
  environment: Record<string, unknown>;
  scenarios: {
    scenario: string;
    status: string;
    load?: { before: number; after: number };
  }[];
  samples: Sample[];
  tasks: Task[];
  schema?: { tools: number; totalBytes: number };
};
export type Budgets = {
  actionP50Ms: number;
  actionP95Ms: number;
  /** Allowance on "no slower" checks only (observe, screenshot, task wall time). */
  noise: number;
  toolsListBytes: number;
};
export const defaultBudgets: Budgets = {
  actionP50Ms: 10,
  actionP95Ms: 25,
  noise: 0.05,
  toolsListBytes: 45000,
};
type Row = {
  check: string;
  baseline: string;
  candidate: string;
  budget: string;
  result: "pass" | "FAIL" | "n/a";
  note?: string;
};

/** Nearest-rank percentile (the bench's own definition). */
function percentile(values: number[], q: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[
    Math.max(0, Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1))
  ];
}
const fmt = (value: number | undefined, unit = "") =>
  value === undefined ? "–" : `${Math.round(value * 10) / 10}${unit}`;

/**
 * Model-visible tokens of one sample for a client profile. Samples recorded before the per-client
 * profiles existed are derived the same way for both sides: Claude Code reads content (text and
 * images), Codex reads structuredContent when present. Executor needs the whole raw result.
 */
function tokensFor(sample: Sample, profile: Profile): number | undefined {
  if (sample.visible) return sample.visible[profile]?.tokens;
  if (profile === "claudeCode") return sample.tokens.content;
  if (profile === "codex")
    return sample.structuredBytes > 0
      ? Math.ceil(sample.structuredBytes / 4)
      : sample.tokens.content;
  return undefined;
}
function measured(result: BenchResult, scenario: string) {
  return result.samples.filter(
    (sample) => sample.scenario === scenario && !sample.warmup && sample.ok,
  );
}
function status(result: BenchResult, scenario: string) {
  return (
    result.scenarios.find((item) => item.scenario === scenario)?.status ??
    "missing"
  );
}
/** Per-iteration token sums of a task's calls; empty when any call lacks the profile. */
function taskTokens(
  result: BenchResult,
  scenario: string,
  profile: Profile,
): number[] {
  const sums = new Map<number, number>();
  let missing = false;
  for (const sample of result.samples) {
    if (sample.scenario !== scenario || sample.warmup) continue;
    const value = tokensFor(sample, profile);
    if (value === undefined) missing = true;
    else sums.set(sample.iteration, (sums.get(sample.iteration) ?? 0) + value);
  }
  return missing ? [] : [...sums.values()];
}
function loadRange(result: BenchResult) {
  const loads = result.scenarios.flatMap((item) =>
    item.load ? [item.load.before, item.load.after] : [],
  );
  return loads.length
    ? `${Math.min(...loads)}–${Math.max(...loads)}`
    : "unknown";
}

export function gate(
  baseline: BenchResult,
  candidate: BenchResult,
  budgets: Budgets = defaultBudgets,
) {
  const rows: Row[] = [];
  const allowance = 1 + budgets.noise;
  const compareTime = (
    check: string,
    scenario: string,
    q: number,
    budget: (base: number) => number,
    budgetText: string,
  ) => {
    const base = percentile(
      measured(baseline, scenario).map((s) => s.wallMs),
      q,
    );
    const candidateStatus = status(candidate, scenario);
    const cand = percentile(
      measured(candidate, scenario).map((s) => s.wallMs),
      q,
    );
    if (base === undefined)
      return rows.push({
        check,
        baseline: "–",
        candidate: fmt(cand, " ms"),
        budget: budgetText,
        result: "n/a",
        note: "not in baseline",
      });
    if (candidateStatus !== "measured" || cand === undefined)
      return rows.push({
        check,
        baseline: fmt(base, " ms"),
        candidate: fmt(cand, " ms"),
        budget: budgetText,
        result: "FAIL",
        note: `candidate scenario ${candidateStatus}`,
      });
    const limit = budget(base);
    rows.push({
      check,
      baseline: fmt(base, " ms"),
      candidate: fmt(cand, " ms"),
      budget: `${budgetText} (≤ ${fmt(limit, " ms")})`,
      result: cand <= limit ? "pass" : "FAIL",
      note: cand <= limit ? undefined : `+${fmt(cand - base, " ms")}`,
    });
  };
  // A js cell that read app content carries the "[untrusted data]" flag as a leading text item
  // (prompt-injection hygiene, docs/features/consent.md); the gate allows exactly that item on top
  // of the baseline, as each profile counts it: its text for Claude Code and Codex, the serialized
  // item for Executor's whole-result view (4 bytes per token, as e2e/bench.ts counts).
  const flagItem = `${JSON.stringify({ type: "text", text: dataFlag })},`;
  const untrustedFlagTokens: Record<Profile, number> = {
    claudeCode: Math.ceil(dataFlag.length / 4),
    codex: Math.ceil(dataFlag.length / 4),
    executor: Math.ceil(flagItem.length / 4),
  };
  const compareTokens = (
    check: string,
    base: number[],
    cand: number[],
    candidateOk: boolean,
    extra = 0,
  ) => {
    const b = percentile(base, 0.5);
    const c = percentile(cand, 0.5);
    if (b === undefined)
      return rows.push({
        check,
        baseline: "–",
        candidate: fmt(c),
        budget: "≤ baseline",
        result: "n/a",
        note: "baseline has no such profile",
      });
    if (!candidateOk || c === undefined)
      return rows.push({
        check,
        baseline: fmt(b),
        candidate: fmt(c),
        budget: "≤ baseline",
        result: "FAIL",
        note: "candidate not measured",
      });
    rows.push({
      check,
      baseline: fmt(b),
      candidate: fmt(c),
      budget: extra
        ? `≤ baseline + ${extra} (untrusted-data flag)`
        : "≤ baseline",
      result: c <= b + extra ? "pass" : "FAIL",
      note:
        c <= b + extra ? undefined : `+${Math.round(((c - b) / b) * 100)} %`,
    });
  };

  for (const action of ["click", "type", "press_key", "scroll", "set_value"]) {
    compareTime(
      `${action} p50`,
      action,
      0.5,
      (base) => base + budgets.actionP50Ms,
      `+${budgets.actionP50Ms} ms`,
    );
    compareTime(
      `${action} p95`,
      action,
      0.95,
      (base) => base + budgets.actionP95Ms,
      `+${budgets.actionP95Ms} ms`,
    );
  }
  for (const scenario of [
    "observe.default",
    "observe.limit10",
    "observe.screenshot",
    "screenshot",
  ]) {
    compareTime(
      `${scenario} p50`,
      scenario,
      0.5,
      (base) => base * allowance,
      `no slower (+${budgets.noise * 100} %)`,
    );
    for (const profile of profiles)
      compareTokens(
        `${scenario} tokens, ${profileLabels[profile]}`,
        measured(baseline, scenario).flatMap(
          (s) => tokensFor(s, profile) ?? [],
        ),
        measured(candidate, scenario).flatMap(
          (s) => tokensFor(s, profile) ?? [],
        ),
        status(candidate, scenario) === "measured",
      );
  }
  if (candidate.schema)
    rows.push({
      check: "tools/list bytes (default profile)",
      baseline: baseline.schema
        ? `${baseline.schema.totalBytes} (${baseline.schema.tools} tools)`
        : "–",
      candidate: `${candidate.schema.totalBytes} (${candidate.schema.tools} tools)`,
      budget: `≤ ${budgets.toolsListBytes}`,
      result:
        candidate.schema.totalBytes <= budgets.toolsListBytes ? "pass" : "FAIL",
      note:
        candidate.schema.totalBytes <= budgets.toolsListBytes
          ? undefined
          : `+${candidate.schema.totalBytes - budgets.toolsListBytes} bytes over`,
    });
  else
    rows.push({
      check: "tools/list bytes (default profile)",
      baseline: "–",
      candidate: "–",
      budget: `≤ ${budgets.toolsListBytes}`,
      result: "FAIL",
      note: "candidate has no schema report",
    });

  for (const mode of ["single-tools", "js-cell"]) {
    const scenario = `task.${mode}`;
    const runs = (result: BenchResult) =>
      result.tasks.filter((task) => task.mode === mode && !task.warmup);
    const candidateRuns = runs(candidate);
    const allPassed =
      candidateRuns.length > 0 && candidateRuns.every((task) => task.passed);
    rows.push({
      check: `${scenario} runs passed`,
      baseline: `${runs(baseline).filter((t) => t.passed).length}/${runs(baseline).length}`,
      candidate: `${candidateRuns.filter((t) => t.passed).length}/${candidateRuns.length}`,
      budget: "all",
      result: allPassed ? "pass" : "FAIL",
    });
    const base = percentile(
      runs(baseline)
        .filter((t) => t.passed)
        .map((t) => t.wallMs),
      0.5,
    );
    const cand = percentile(
      candidateRuns.filter((t) => t.passed).map((t) => t.wallMs),
      0.5,
    );
    if (base === undefined)
      rows.push({
        check: `${scenario} wall`,
        baseline: "–",
        candidate: fmt(cand, " ms"),
        budget: "no worse",
        result: "n/a",
        note: "not in baseline",
      });
    else
      rows.push({
        check: `${scenario} wall (sum of calls)`,
        baseline: fmt(base, " ms"),
        candidate: fmt(cand, " ms"),
        budget: `no worse (+${budgets.noise * 100} %, ≤ ${fmt(base * allowance, " ms")})`,
        result:
          cand !== undefined && cand <= base * allowance ? "pass" : "FAIL",
        note:
          cand !== undefined && cand > base * allowance
            ? `+${fmt(cand - base, " ms")}`
            : undefined,
      });
    for (const profile of profiles)
      compareTokens(
        `${scenario} tokens, ${profileLabels[profile]}`,
        taskTokens(baseline, scenario, profile),
        taskTokens(candidate, scenario, profile),
        candidateRuns.length > 0,
        mode === "js-cell" ? untrustedFlagTokens[profile] : 0,
      );
  }

  const failed = rows.filter((row) => row.result === "FAIL").length;
  const measuredRepeats = Math.min(
    ...["click", "observe.default"].map(
      (scenario) =>
        measured(candidate, scenario).length || Number.POSITIVE_INFINITY,
    ),
  );
  const lines = [
    `# Performance gate: ${candidate.label} vs ${baseline.label}`,
    "",
    `- Verdict: **${failed ? `FAIL (${failed} breach${failed === 1 ? "" : "es"})` : "PASS"}**`,
    `- Baseline: ${baseline.environment.commit} (${baseline.startedAt}), ${baseline.repeat} repetitions, load ${loadRange(baseline)}, worker ${baseline.environment.workerBuildId}.`,
    `- Candidate: ${candidate.environment.commit} (${candidate.startedAt}), ${candidate.repeat} repetitions, load ${loadRange(candidate)}, worker ${candidate.environment.workerBuildId}.${measuredRepeats < 10 ? " Fewer than 10 measured repetitions: p95 is unreliable; rerun with --repeat 20." : ""}`,
    "- Shared development Mac; medians and nearest-rank p95. Tokens are estimates (4 bytes per text token, images after the Claude downscale).",
    "",
    "| Check | Baseline | Candidate | Budget | Result | Note |",
    "| --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (row) =>
        `| ${row.check} | ${row.baseline} | ${row.candidate} | ${row.budget} | ${row.result} | ${row.note ?? ""} |`,
    ),
  ];
  return { rows, failed, markdown: `${lines.join("\n")}\n` };
}
