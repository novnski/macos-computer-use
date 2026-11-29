// Failure contracts, written before the controller:
// - A plan cannot be overwritten, tampered with, or resumed against a different plan.
// - Duplicate/unknown task results and mismatched round identities fail before a checkpoint.
// - Smoke selects only catalog tasks and stable prior-pass canaries; it cannot establish plateau.
// - A recovered tool error cannot become a product cause; terminal correlated evidence can.
// - Runner/infrastructure evidence is excluded from valid scores and interrupts iteration.
// - Partial/incompatible rounds cannot establish plateau; score and latency must both flatten.
// - Watcher log rewrites cannot silently lose events; resume consumes complete new lines once.
// - Commands remain data: a malicious supplied command is never invoked.
// - RM-084 sparse stalls latch attention without fabricating a failed result or cause.
// - Unknown trace payloads never enter artifacts; explicit report modes must match the plan.
// - Baseline runner rows are not canaries or valid pairs; history cannot repeat this round.
// - Threshold changes cannot establish plateau; source hashes pin exact UTF-8 bytes.
// This is a subprocess E2E of the offline CLI, run only in a test VM. No model, worker or UI.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Analysis, Plan, Request, State } from "../eval/lib/iteration.js";
import { verifyAudit } from "./benchmark-iteration-audit.js";
import { verifyStopping } from "./benchmark-iteration-stopping.js";

if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
  throw new Error("benchmark-iteration E2E runs in the test VM only");

const root = resolve(import.meta.dir, "..");
const output = resolve(root, "artifacts/benchmark-iteration");
await mkdir(output, { recursive: true });
const workspace = await mkdtemp(resolve(output, "fixtures-"));
await writeFile(
  resolve(output, "result.json"),
  JSON.stringify({ ok: false, status: "running", workspace }),
);
// The native controller, through the public source-rooted launcher.
const cli = resolve(root, "scripts/mcu-dev");
const checks: string[] = [];
async function json(path: string, value: unknown) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
async function read<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}
async function run(args: string[], ok = true) {
  const proc = Bun.spawn([cli, "eval-iteration", ...args], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
    // PATH plus the launcher's switch for the VM's prebuilt driver.
    env: { PATH: process.env.PATH ?? "", MACOS_COMPUTER_USE_E2E_VM: "1" },
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  assert.equal(exit === 0, ok, `${args.join(" ")}\n${stdout}\n${stderr}`);
  return { stdout, stderr, exit };
}

const catalog = Array.from({ length: 15 }, (_, i) => ({
  family: "macarena",
  task: `task-${String(i).padStart(2, "0")}`,
  verificationSuite: "native-actions",
}));
const key = (i: number) => `macarena/${catalog[i].task}`;
const previous = resolve(workspace, "previous.json");
const rows = catalog.map((task) => ({
  ...task,
  outcome: "passed",
  status: "done",
  score: 1,
  episode: `episodes/${task.task}`,
  instruction: `Complete ${task.task}`,
  costUsd: 0.01,
  errors: {},
}));
await json(previous, { round: "baseline", results: rows });
const request: Request = {
  round: "smoke-fixture",
  mode: "smoke",
  commit: "a".repeat(40),
  protocol: { model: "synthetic", environment: "fixture-v1", delayScale: 0.3 },
  catalog,
  targets: [key(14)],
  canaries: 10,
  limits: { maxRounds: 9, maxCostUsd: 10, maxElapsedMs: 100000 },
  plateau: { rounds: 3, minScoreGain: 0.01, minLatencyGain: 0.01 },
  commands: [
    {
      name: "lab-round",
      argv: [
        process.execPath,
        "-e",
        `require('node:fs').writeFileSync(${JSON.stringify(resolve(workspace, "must-not-exist"))}, 'executed')`,
      ],
    },
  ],
};
const input = resolve(workspace, "request.json");
const planPath = resolve(workspace, "plan.json");
const state = resolve(workspace, "state.json");
await json(input, request);
await run([
  "plan",
  "--input",
  input,
  "--previous",
  previous,
  "--out",
  planPath,
]);
const plan = await read<Plan>(planPath);
assert.equal(plan.tasks.length, 11);
assert.deepEqual(
  plan.canaryTasks,
  catalog.slice(0, 10).map((_, i) => key(i)),
);
assert.equal(plan.commands[0].execution, "manual-only");
await run(["commands", "--plan", planPath]);
assert.equal(existsSync(resolve(workspace, "must-not-exist")), false);
await run(["plan", "--input", input, "--out", planPath], false);
await json(input, { ...request, canaries: 11 });
await run(
  [
    "plan",
    "--input",
    input,
    "--previous",
    previous,
    "--out",
    resolve(workspace, "too-many-canaries.json"),
  ],
  false,
);
await json(input, request);
checks.push("immutable smoke selection and commands remain data");

await run(["status", "--plan", planPath, "--state", state]);
const reportPath = resolve(workspace, "report.json");
const selected = rows.filter((row) =>
  plan.tasks.includes(`${row.family}/${row.task}`),
);
const report = {
  round: request.round,
  results: selected,
  planDigest: plan.digest,
};
await json(reportPath, { ...report, results: [...selected, selected[0]] });
await run(
  [
    "analyze",
    "--plan",
    planPath,
    "--report",
    reportPath,
    "--state",
    state,
    "--out",
    resolve(workspace, "duplicate"),
  ],
  false,
);
await json(reportPath, { ...report, round: "other" });
await run(
  [
    "analyze",
    "--plan",
    planPath,
    "--report",
    reportPath,
    "--state",
    state,
    "--out",
    resolve(workspace, "other"),
  ],
  false,
);
await json(reportPath, { ...report, results: [...selected, rows[12]] });
await run(
  [
    "analyze",
    "--plan",
    planPath,
    "--report",
    reportPath,
    "--state",
    state,
    "--out",
    resolve(workspace, "unknown"),
  ],
  false,
);
await json(reportPath, { ...report, schemaVersion: 2, modes: ["full"] });
await run(
  [
    "analyze",
    "--plan",
    planPath,
    "--report",
    reportPath,
    "--state",
    state,
    "--out",
    resolve(workspace, "wrong-mode"),
  ],
  false,
);
checks.push("duplicate, wrong-round and unplanned reports rejected");

const failed = selected.map((row, i) => ({
  ...row,
  ...(i < 6 ? { score: 0, outcome: "wrong_result" } : {}),
}));
const tracesPath = resolve(workspace, "traces.jsonl");
const trace = (index: number, layer: string, terminal = true) => ({
  family: "macarena",
  task: failed[index].task,
  requestId: `r-${index}`,
  layer,
  phase: "execute",
  status: "error",
  terminal,
  code: `${layer}_failure`,
  expected: "native fixture state matches requested value",
  durationMs: 5,
  artifact: "trace.jsonl:1",
});
await writeFile(
  tracesPath,
  [
    {
      ...trace(0, "product"),
      toolArguments: "PRIVATE_TRACE_PAYLOAD",
      credential: "PRIVATE_TRACE_PAYLOAD",
    },
    trace(1, "runner"),
    trace(2, "infrastructure"),
    trace(3, "model"),
    trace(4, "product", false),
    { ...trace(4, "product", false), status: "ok", code: "completed" },
  ]
    .map((value) => JSON.stringify(value))
    .join("\n"),
);
await json(reportPath, { ...report, results: failed });
const analyzed = resolve(workspace, "analysis");
await run([
  "analyze",
  "--plan",
  planPath,
  "--report",
  reportPath,
  "--traces",
  tracesPath,
  "--state",
  state,
  "--out",
  analyzed,
]);
const result = await read<Analysis>(resolve(analyzed, "analysis.json"));
assert.deepEqual(
  result.triage.slice(0, 6).map((row) => row.classification),
  [
    "product",
    "runner",
    "infrastructure",
    "model",
    "needs_review",
    "needs_review",
  ],
);
assert.equal(result.scores[0].valid, 9);
assert.equal(result.stop.recommendation, "stop_for_infrastructure");
assert.equal(result.comparison.paired, 9);
assert.equal(result.comparison.comparable, false);
assert.equal(
  (await readFile(resolve(analyzed, "analysis.json"), "utf8")).includes(
    "PRIVATE_TRACE_PAYLOAD",
  ),
  false,
);
assert.equal(
  (
    await read<{ status: string; sent: boolean }>(
      resolve(analyzed, "issues.json"),
    )
  ).status,
  "UNSENT",
);
assert.equal(
  result.issues.every((issue) => issue.status === "UNSENT"),
  true,
);
assert.equal(
  result.issues.find((issue) => issue.classification === "product")
    ?.verificationSuites[0],
  "native-actions",
);
await run([
  "analyze",
  "--plan",
  planPath,
  "--report",
  reportPath,
  "--traces",
  tracesPath,
  "--state",
  state,
  "--out",
  analyzed,
]);
const manifest = await read<{ files: Record<string, string> }>(
  resolve(analyzed, "manifest.json"),
);
for (const [name, expected] of Object.entries(manifest.files)) {
  assert.equal(
    createHash("sha256")
      .update(await readFile(resolve(analyzed, name)))
      .digest("hex"),
    expected,
  );
}
checks.push(
  "terminal correlation, cautious triage, valid score, paired comparison and idempotent resume",
);

const stalledReport = resolve(workspace, "stalled-report.json");
const stalledTraces = resolve(workspace, "triage-traces.jsonl");
await json(stalledReport, { ...report, results: selected.slice(1) });
await writeFile(
  stalledTraces,
  `${JSON.stringify({ ...trace(0, "infrastructure", false), code: "operation_stalled", expected: "operation_progress_or_terminal_result" })}\n`,
);
await run([
  "analyze",
  "--plan",
  planPath,
  "--report",
  stalledReport,
  "--traces",
  stalledTraces,
  "--state",
  resolve(workspace, "stalled-state.json"),
  "--out",
  resolve(workspace, "stalled"),
]);
const stalled = await read<Analysis>(
  resolve(workspace, "stalled/analysis.json"),
);
assert.equal(stalled.stop.recommendation, "stop_for_infrastructure");
assert.equal(stalled.traceAlerts.length, 1);
assert.equal(stalled.triage.length, 0);
assert.equal(stalled.scores[0].invalid, 0);
assert.equal(stalled.missingTasks.length, 1);
checks.push(
  "RM-084 sparse nonterminal stall preserves scores and pending tasks while requesting attention",
);

const pendingTerminalTraces = resolve(
  workspace,
  "pending-terminal-traces.jsonl",
);
await writeFile(
  pendingTerminalTraces,
  `${JSON.stringify(trace(0, "runner"))}\n`,
);
await run([
  "analyze",
  "--plan",
  planPath,
  "--report",
  stalledReport,
  "--traces",
  pendingTerminalTraces,
  "--state",
  resolve(workspace, "pending-terminal-state.json"),
  "--out",
  resolve(workspace, "pending-terminal"),
]);
const pendingTerminal = await read<Analysis>(
  resolve(workspace, "pending-terminal/analysis.json"),
);
assert.equal(pendingTerminal.stop.recommendation, "stop_for_infrastructure");
assert.equal(pendingTerminal.traceAlerts[0].terminal, true);
assert.equal(pendingTerminal.scores[0].invalid, 0);
assert.equal(pendingTerminal.completedTasks.length, selected.length - 1);
checks.push(
  "pending terminal runner evidence raises attention without inventing a completed result",
);

const conflictTraces = resolve(workspace, "conflicts.jsonl");
await writeFile(
  conflictTraces,
  [trace(0, "product"), trace(0, "infrastructure")]
    .map((value) => JSON.stringify(value))
    .join("\n"),
);
await run([
  "analyze",
  "--plan",
  planPath,
  "--report",
  reportPath,
  "--traces",
  conflictTraces,
  "--state",
  resolve(workspace, "conflict-state.json"),
  "--out",
  resolve(workspace, "conflict"),
]);
const conflict = await read<Analysis>(
  resolve(workspace, "conflict/analysis.json"),
);
assert.equal(conflict.triage[0].classification, "needs_review");
assert.equal(conflict.triage[0].confidence, "low");
assert.equal(conflict.scores[0].invalid, 1);

const invalidBaseline = resolve(workspace, "invalid-baseline.json");
await json(invalidBaseline, {
  round: "invalid-baseline",
  schemaVersion: 2,
  results: rows.map((row, i) =>
    i === 0
      ? { ...row, classification: "runner", score: 0, outcome: "wrong_result" }
      : row,
  ),
});
const pairedPlanPath = resolve(workspace, "paired-plan.json");
await json(input, { ...request, targets: [key(0), key(14)] });
await run([
  "plan",
  "--input",
  input,
  "--previous",
  invalidBaseline,
  "--out",
  pairedPlanPath,
]);
const pairedPlan = await read<Plan>(pairedPlanPath);
await json(input, request);
assert.equal(pairedPlan.tasks.length, 12);
assert.equal(pairedPlan.canaryTasks.includes(key(0)), false);
const pairedReport = resolve(workspace, "paired-report.json");
await json(pairedReport, {
  round: request.round,
  planDigest: pairedPlan.digest,
  results: rows.filter((row) =>
    pairedPlan.tasks.includes(`${row.family}/${row.task}`),
  ),
});
await run([
  "analyze",
  "--plan",
  pairedPlanPath,
  "--report",
  pairedReport,
  "--state",
  resolve(workspace, "paired-state.json"),
  "--out",
  resolve(workspace, "paired"),
]);
assert.equal(
  (await read<Analysis>(resolve(workspace, "paired/analysis.json"))).comparison
    .paired,
  11,
);
checks.push(
  "cross-layer causes stay unresolved and known-invalid baseline rows are excluded from canaries",
);

const log = resolve(workspace, "watch.log");
await writeFile(log, "EVENT progress: 5 results\nEVENT stalled: no log line");
await run(["events", "--plan", planPath, "--state", state, "--log", log]);
assert.equal((await read<State>(state)).events.length, 1);
await writeFile(
  log,
  "EVENT progress: 5 results\nEVENT stalled: no log line for 420s\n",
);
await run(["events", "--plan", planPath, "--state", state, "--log", log]);
await run(["events", "--plan", planPath, "--state", state, "--log", log]);
assert.equal((await read<State>(state)).events.length, 2);
assert.equal((await read<State>(state)).attention, true);
await writeFile(log, "EVENT progress: rewritten\n");
await run(
  ["events", "--plan", planPath, "--state", state, "--log", log],
  false,
);
const tampered = resolve(workspace, "tampered.json");
await json(tampered, { ...plan, round: "edited" });
await run(["status", "--plan", tampered, "--state", state], false);
checks.push(
  "complete-line watcher cursor, deduplication, attention and tamper rejection",
);

const unicodeLog = resolve(workspace, "unicode-watch.log");
await writeFile(unicodeLog, "EVENT heartbeat: π\r\nEVENT progress: ✓\n");
const invalidCursorState = resolve(workspace, "invalid-cursor-state.json");
await json(invalidCursorState, { ...(await read<State>(state)), cursors: [] });
await run(
  [
    "events",
    "--plan",
    planPath,
    "--state",
    invalidCursorState,
    "--log",
    unicodeLog,
  ],
  false,
);
await run([
  "events",
  "--plan",
  planPath,
  "--state",
  state,
  "--log",
  unicodeLog,
]);
const unicodeState = await read<State>(state);
assert.equal(
  unicodeState.cursors[unicodeLog].bytes,
  Buffer.byteLength(await readFile(unicodeLog, "utf8")),
);
assert.equal(
  unicodeState.events.at(-1)?.offset,
  Buffer.byteLength("EVENT heartbeat: π\r\n"),
);
await writeFile(unicodeLog, "EVENT heartbeat: π\r\n");
await run(
  ["events", "--plan", planPath, "--state", state, "--log", unicodeLog],
  false,
);
const rotatedLog = resolve(workspace, "unicode-watch-2.log");
await writeFile(rotatedLog, "EVENT progress: new file\n");
await run([
  "events",
  "--plan",
  planPath,
  "--state",
  state,
  "--log",
  rotatedLog,
]);
const invalidUtf8 = resolve(workspace, "invalid-utf8.log");
await writeFile(invalidUtf8, Buffer.from([0x45, 0x56, 0xff, 0x0a]));
await run(
  ["events", "--plan", planPath, "--state", state, "--log", invalidUtf8],
  false,
);
checks.push(
  "watcher byte offsets handle UTF-8 and rotation paths; truncation and invalid UTF-8 fail",
);

const history = await verifyStopping({
  workspace,
  input,
  request,
  rows,
  run,
  read,
  json,
  checks,
});

await verifyAudit({ workspace, request, rows, run, read, json, checks });

await run(
  [
    "status",
    "--plan",
    resolve(workspace, "full-fixture-0.json"),
    "--state",
    state,
  ],
  false,
);
const altered = await read<Analysis>(history[0]);
const alteredPath = resolve(workspace, "altered-history.json");
await json(alteredPath, { ...altered, costUsd: 0 });
const repeatedPlanPath = resolve(workspace, "repeated-plan.json");
await json(input, {
  ...request,
  round: "full-fixture-2",
  mode: "full",
  protocol: { ...request.protocol, delayScale: 1 },
  commit: "b".repeat(40),
});
await run(["plan", "--input", input, "--out", repeatedPlanPath]);
const repeatedPlan = await read<Plan>(repeatedPlanPath);
const repeatedReportPath = resolve(workspace, "repeated-report.json");
await json(repeatedReportPath, {
  round: "full-fixture-2",
  results: rows,
  planDigest: repeatedPlan.digest,
});
await run(
  [
    "analyze",
    "--plan",
    repeatedPlanPath,
    "--report",
    repeatedReportPath,
    "--state",
    resolve(workspace, "bad-history-state.json"),
    "--out",
    resolve(workspace, "bad-history"),
    "--history",
    alteredPath,
  ],
  false,
);
checks.push("resume rejects a different plan and modified analysis history");

await run(
  [
    "analyze",
    "--plan",
    repeatedPlanPath,
    "--report",
    repeatedReportPath,
    "--state",
    resolve(workspace, "repeated-round-state.json"),
    "--out",
    resolve(workspace, "repeated-round"),
    "--history",
    history[2],
  ],
  false,
);
const pinnedAnalysis = resolve(analyzed, "analysis.json");
const pinnedBytes = await readFile(pinnedAnalysis, "utf8");
await writeFile(pinnedAnalysis, `${pinnedBytes}\n`);
await run(["status", "--plan", planPath, "--state", state], false);
await writeFile(pinnedAnalysis, pinnedBytes);
checks.push(
  "checkpointed analysis bytes cannot change and current round cannot be supplied as history",
);

const baselineBytes = await readFile(previous, "utf8");
await writeFile(previous, `${baselineBytes}\n`);
await run(
  [
    "analyze",
    "--plan",
    planPath,
    "--report",
    reportPath,
    "--state",
    state,
    "--out",
    resolve(workspace, "changed-baseline"),
  ],
  false,
);
await writeFile(previous, baselineBytes);
checks.push(
  "baseline bytes are pinned and bundle artifact hashes independently verify",
);

await mkdir(output, { recursive: true });
await json(resolve(output, "result.json"), {
  ok: true,
  checks,
  workspace,
  cli,
  planDigest: plan.digest,
  analysis: resolve(analyzed, "analysis.json"),
  plateau: history[2],
});
await writeFile(
  resolve(output, "result.md"),
  `# Benchmark iteration synthetic E2E\n\nPASS ${checks.length} scenarios. Fixture: ${workspace}\n\n${checks.map((check) => `- ${check}`).join("\n")}\n\nNo live lab, UI, worker, API call or supplied command ran.\n`,
);
console.log(
  `PASS benchmark-iteration: ${checks.length} scenarios; ${output}/result.json`,
);
