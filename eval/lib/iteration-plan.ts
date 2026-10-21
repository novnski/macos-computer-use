// Offline benchmark control. Imports no VM, model, process-launch or credential code.
import { createHash } from "node:crypto";

export type Classification =
  | "product"
  | "runner"
  | "infrastructure"
  | "model"
  | "needs_review";
export type CatalogTask = {
  family: string;
  task: string;
  verificationSuite: string;
};
export type Protocol = {
  model: string;
  environment: string;
  delayScale: number;
  [key: string]: unknown;
};
export type Request = {
  round: string;
  mode: "smoke" | "full";
  commit: string;
  protocol: Protocol;
  catalog: CatalogTask[];
  targets?: string[];
  canaries?: number;
  limits: { maxRounds: number; maxCostUsd: number; maxElapsedMs: number };
  plateau: { rounds: number; minScoreGain: number; minLatencyGain: number };
  commands?: { name: string; argv: string[] }[];
};
export type Row = {
  family: string;
  task: string;
  outcome: string;
  status: string;
  score: number;
  episode: string;
  instruction?: string;
  costUsd?: number;
  errors?: Record<string, number>;
  classification?: Classification | "passed";
};
export type Report = {
  round: string;
  results: Row[];
  planDigest?: string;
  iterationLatencyMs?: number;
  modes?: ("smoke" | "full" | "unspecified")[];
};
export type Reference = { path: string; sha256: string };
export type Plan = Omit<Request, "targets" | "canaries" | "commands"> & {
  schemaVersion: 1;
  digest: string;
  protocolHash: string;
  catalogHash: string;
  tasks: string[];
  targetTasks: string[];
  canaryTasks: string[];
  previous?: Reference;
  commands: { name: string; argv: string[]; execution: "manual-only" }[];
};
// Explicit normalized evidence; error status alone is not a causal attribution.
export type Trace = {
  family: string;
  task: string;
  requestId: string;
  layer: Exclude<Classification, "needs_review">;
  phase: string;
  code: string;
  status: "ok" | "error";
  terminal: boolean;
  artifact: string;
  expected?: string;
  durationMs?: number;
};
export type Triage = {
  task: string;
  episode: string;
  classification: Classification;
  confidence: "high" | "low";
  reason: string;
  observed: string;
  phase: string;
  code: string;
  expected: string;
  verificationSuite: string;
  evidence: Trace[];
};
export type Score = {
  family: string;
  planned: number;
  observed: number;
  missing: number;
  passed: number;
  validPassed: number;
  unreachable: number;
  invalid: number;
  reachable: number;
  valid: number;
  rawRate: number | null;
  validRate: number | null;
  wilson95: [number, number] | null;
};
export type Comparison = {
  comparable: boolean;
  paired: number;
  fixed: string[];
  regressed: string[];
  missingNow: string[];
  added: string[];
};
export type Analysis = {
  schemaVersion: 1;
  digest: string;
  planDigest: string;
  round: string;
  mode: "smoke" | "full";
  commit: string;
  protocolHash: string;
  catalogHash: string;
  taskSetHash: string;
  plateauHash: string;
  sources: {
    report: Reference;
    traces?: Reference;
    previous?: Reference;
    history: Reference[];
  };
  attested: boolean;
  complete: boolean;
  completedTasks: string[];
  validTasks: string[];
  passedTasks: string[];
  missingTasks: string[];
  costUsd: number;
  iterationLatencyMs: number | null;
  elapsedMs: number;
  scores: Score[];
  comparison: Comparison;
  triage: Triage[];
  traceAlerts: Trace[];
  issues: {
    id: string;
    status: "UNSENT";
    classification: Classification;
    phase: string;
    code: string;
    confidence: string;
    tasks: string[];
    expected: string[];
    verificationSuites: string[];
    evidence: {
      task: string;
      episode: string;
      observed: string;
      requestIds: string[];
      artifacts: string[];
    }[];
  }[];
  warnings: string[];
  stop: {
    recommendation:
      | "continue"
      | "stop_for_infrastructure"
      | "stop_budget"
      | "review_regressions"
      | "await_complete_round"
      | "plateau_candidate";
    reasons: string[];
  };
};
export type WatchEvent = {
  id: string;
  kind: "progress" | "problem" | "runner_exited" | "stalled" | "heartbeat";
  detail: string;
  offset: number;
  source: string;
  shouldStop: boolean;
};
export type State = {
  schemaVersion: 1;
  planDigest: string;
  completedTasks: string[];
  analysis?: Reference;
  status: "planned" | "in_progress" | "complete";
  attention: boolean;
  cursors: Record<string, { bytes: number; sha256: string }>;
  events: WatchEvent[];
};

export const taskKey = (task: Pick<CatalogTask, "family" | "task">) =>
  `${task.family}/${task.task}`;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 8192;
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const ratio = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1;
export function requireValue(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new Error(message);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (record(value))
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const digest = (value: unknown) => hash(canonical(value));
export const unique = (values: string[]) => [...new Set(values)].sort();
export const layers = ["infrastructure", "runner", "product", "model"] as const;
export const invalidReportRow = (row: Row) =>
  row.outcome === "infrastructure" ||
  row.status === "infrastructure" ||
  row.classification === "runner" ||
  row.classification === "infrastructure";

export function validateReport(value: unknown): Report {
  requireValue(
    record(value) && nonempty(value.round) && Array.isArray(value.results),
    "report requires round and results",
  );
  const keys = new Set<string>();
  for (const row of value.results) {
    requireValue(
      record(row) &&
        nonempty(row.family) &&
        nonempty(row.task) &&
        nonempty(row.outcome) &&
        nonempty(row.status) &&
        nonempty(row.episode) &&
        ratio(row.score),
      "invalid report row",
    );
    requireValue(
      row.costUsd === undefined ||
        (typeof row.costUsd === "number" &&
          Number.isFinite(row.costUsd) &&
          row.costUsd >= 0),
      "invalid report cost",
    );
    requireValue(
      row.instruction === undefined || typeof row.instruction === "string",
      "invalid instruction",
    );
    requireValue(
      row.errors === undefined ||
        (record(row.errors) &&
          Object.values(row.errors).every(
            (count) => Number.isInteger(count) && Number(count) >= 0,
          )),
      "invalid report error counts",
    );
    requireValue(
      row.classification === undefined ||
        [...layers, "needs_review", "passed"].includes(
          String(row.classification),
        ),
      "invalid report classification",
    );
    requireValue(
      (row.outcome === "passed") === row.score >= 1,
      "report pass must mean score >= 1",
    );
    const key = taskKey(row as Row);
    requireValue(!keys.has(key), `duplicate task result: ${key}`);
    keys.add(key);
  }
  requireValue(
    value.iterationLatencyMs === undefined ||
      positive(value.iterationLatencyMs),
    "invalid iterationLatencyMs",
  );
  requireValue(
    value.planDigest === undefined || typeof value.planDigest === "string",
    "invalid report planDigest",
  );
  requireValue(
    value.modes === undefined ||
      (Array.isArray(value.modes) &&
        value.modes.length > 0 &&
        value.modes.every(
          (mode) =>
            mode === "smoke" || mode === "full" || mode === "unspecified",
        )),
    "invalid report modes",
  );
  return value as Report;
}

export function makePlan(
  value: unknown,
  previous?: { report: Report; reference: Reference },
): Plan {
  requireValue(record(value), "request must be an object");
  requireValue(
    nonempty(value.round) && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value.round),
    "invalid round name",
  );
  requireValue(
    value.mode === "smoke" || value.mode === "full",
    "mode must be smoke or full",
  );
  requireValue(
    typeof value.commit === "string" && /^[a-f0-9]{40,64}$/.test(value.commit),
    "commit must be an immutable full SHA",
  );
  requireValue(
    record(value.protocol) &&
      nonempty(value.protocol.model) &&
      nonempty(value.protocol.environment) &&
      positive(value.protocol.delayScale),
    "protocol requires model, environment and positive delayScale",
  );
  requireValue(
    value.mode !== "full" || value.protocol.delayScale === 1,
    "full rounds require delayScale 1",
  );
  requireValue(
    Array.isArray(value.catalog) && value.catalog.length > 0,
    "catalog cannot be empty",
  );
  const seen = new Set<string>();
  for (const task of value.catalog) {
    requireValue(
      record(task) &&
        nonempty(task.family) &&
        nonempty(task.task) &&
        !task.family.includes("/") &&
        !task.task.includes("/") &&
        nonempty(task.verificationSuite),
      "invalid catalog task",
    );
    const key = taskKey(task as CatalogTask);
    requireValue(!seen.has(key), `duplicate catalog task: ${key}`);
    seen.add(key);
  }
  requireValue(
    value.targets === undefined ||
      (Array.isArray(value.targets) &&
        value.targets.every((key) => typeof key === "string" && seen.has(key))),
    "target is absent from catalog",
  );
  requireValue(
    value.canaries === undefined ||
      (Number.isInteger(value.canaries) &&
        Number(value.canaries) >= 0 &&
        Number(value.canaries) <= 10),
    "canaries must be an integer in [0,10]",
  );
  requireValue(
    record(value.limits) &&
      Number.isInteger(value.limits.maxRounds) &&
      positive(value.limits.maxRounds) &&
      positive(value.limits.maxCostUsd) &&
      positive(value.limits.maxElapsedMs),
    "limits require positive maxRounds, maxCostUsd and maxElapsedMs",
  );
  requireValue(
    record(value.plateau) &&
      Number.isInteger(value.plateau.rounds) &&
      Number(value.plateau.rounds) >= 3 &&
      ratio(value.plateau.minScoreGain) &&
      ratio(value.plateau.minLatencyGain),
    "plateau requires at least 3 rounds and gain ratios in [0,1]",
  );
  requireValue(
    value.commands === undefined ||
      (Array.isArray(value.commands) &&
        value.commands.every(
          (command) =>
            record(command) &&
            nonempty(command.name) &&
            Array.isArray(command.argv) &&
            command.argv.length > 0 &&
            command.argv.every(nonempty),
        )),
    "commands require name and nonempty argv",
  );
  const request = value as Request;
  const targets = unique(request.targets ?? []);
  const candidates = unique(
    (previous?.report.results ?? [])
      .filter(
        (row) =>
          row.outcome === "passed" &&
          !invalidReportRow(row) &&
          seen.has(taskKey(row)) &&
          !targets.includes(taskKey(row)),
      )
      .map(taskKey),
  );
  const canaries =
    request.mode === "smoke" ? candidates.slice(0, request.canaries ?? 10) : [];
  const tasks =
    request.mode === "full"
      ? [...seen].sort()
      : unique([...targets, ...canaries]);
  requireValue(tasks.length > 0, "smoke needs targets or prior-pass canaries");
  const catalog = [...request.catalog].sort((a, b) =>
    taskKey(a).localeCompare(taskKey(b)),
  );
  const plan = {
    schemaVersion: 1 as const,
    round: request.round,
    mode: request.mode,
    commit: request.commit,
    protocol: request.protocol,
    protocolHash: digest(request.protocol),
    catalog,
    catalogHash: digest(catalog),
    tasks,
    targetTasks: targets,
    canaryTasks: canaries,
    limits: request.limits,
    plateau: request.plateau,
    previous: previous?.reference,
    commands: (request.commands ?? []).map((command) => ({
      ...command,
      execution: "manual-only" as const,
    })),
  };
  return { ...plan, digest: digest(plan) };
}

export function validatePlan(value: unknown): Plan {
  requireValue(
    record(value) &&
      value.schemaVersion === 1 &&
      typeof value.digest === "string",
    "invalid plan",
  );
  const { digest: actual, ...body } = value;
  requireValue(
    digest(body) === actual,
    "plan digest mismatch: never edit an existing plan",
  );
  const rebuilt = makePlan({ ...value, targets: value.tasks, canaries: 0 });
  requireValue(
    rebuilt.protocolHash === value.protocolHash &&
      rebuilt.catalogHash === value.catalogHash &&
      Array.isArray(value.tasks) &&
      value.tasks.length > 0 &&
      unique(value.tasks as string[]).length === value.tasks.length &&
      (value.tasks as string[]).every((key) => rebuilt.tasks.includes(key)),
    "invalid planned tasks or protocol",
  );
  requireValue(
    Array.isArray(value.targetTasks) &&
      Array.isArray(value.canaryTasks) &&
      value.canaryTasks.length <= 10 &&
      [value.targetTasks, value.canaryTasks].every(
        (selection) =>
          unique(selection).length === selection.length &&
          selection.every(
            (key) =>
              typeof key === "string" &&
              (value.tasks as string[]).includes(key),
          ),
      ) &&
      value.canaryTasks.every(
        (key) => !(value.targetTasks as string[]).includes(key),
      ) &&
      (value.mode === "full"
        ? value.canaryTasks.length === 0
        : digest(unique([...value.targetTasks, ...value.canaryTasks])) ===
          digest(unique(value.tasks as string[]))) &&
      digest(rebuilt.commands) === digest(value.commands),
    "invalid target/canary selection or command execution policy",
  );
  requireValue(
    value.previous === undefined ||
      (record(value.previous) &&
        nonempty(value.previous.path) &&
        typeof value.previous.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(value.previous.sha256)),
    "invalid previous report reference",
  );
  requireValue(
    value.canaryTasks.length === 0 || value.previous !== undefined,
    "canaries require a pinned previous report",
  );
  if (value.mode === "full")
    requireValue(
      digest(value.tasks) === digest(rebuilt.tasks),
      "full plan must contain the complete catalog",
    );
  return value as Plan;
}

export function validateTraces(value: unknown[]): Trace[] {
  const traces: Trace[] = [];
  for (const row of value) {
    requireValue(
      record(row) &&
        nonempty(row.family) &&
        nonempty(row.task) &&
        nonempty(row.requestId) &&
        layers.includes(row.layer as (typeof layers)[number]) &&
        nonempty(row.phase) &&
        nonempty(row.code) &&
        nonempty(row.artifact) &&
        (row.status === "ok" || row.status === "error") &&
        typeof row.terminal === "boolean",
      "invalid normalized trace (task/family/requestId/layer/phase/code/status/terminal/artifact required)",
    );
    requireValue(
      row.durationMs === undefined ||
        (typeof row.durationMs === "number" &&
          Number.isFinite(row.durationMs) &&
          row.durationMs >= 0),
      "invalid trace duration",
    );
    requireValue(
      row.expected === undefined || typeof row.expected === "string",
      "invalid trace expected state",
    );
    // Keep the RM-084 metadata contract only. An adapter's additional payload must
    // never be copied into issue drafts or the analysis artifact.
    traces.push({
      family: row.family,
      task: row.task,
      requestId: row.requestId,
      layer: row.layer as Trace["layer"],
      phase: row.phase,
      code: row.code,
      status: row.status,
      terminal: row.terminal,
      artifact: row.artifact,
      ...(row.expected === undefined
        ? {}
        : { expected: row.expected as string }),
      ...(row.durationMs === undefined
        ? {}
        : { durationMs: row.durationMs as number }),
    });
  }
  return traces;
}
