// Failure contracts, written before the controller:
// - A plan cannot be overwritten, tampered with, or resumed against a different plan.
// - Duplicate/unknown task results and mismatched round identities fail before a checkpoint.
// - Smoke selects only catalog tasks and stable prior-pass canaries; it cannot establish plateau.
// - A recovered tool error cannot become a product cause; terminal correlated evidence can.
// - Runner/infrastructure evidence is excluded from valid scores and interrupts iteration.
// - Partial/incompatible rounds cannot establish plateau; score and latency must both flatten.
// - Watcher log rewrites cannot silently lose events; resume consumes complete new lines once.
// - Commands remain data: a malicious supplied command is never invoked.
// This is a subprocess E2E of the offline CLI, run only in a test VM. No model, worker or UI.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Analysis, Plan, State } from "../eval/lib/iteration.js";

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
const cli = resolve(root, "eval/iteration.ts");
const checks: string[] = [];
async function json(path: string, value: unknown) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
async function read<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}
async function run(args: string[], ok = true) {
  const proc = Bun.spawn([process.execPath, cli, ...args], {
    cwd: workspace,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "" },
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
const request = {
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
    trace(0, "product"),
    trace(1, "runner"),
    trace(2, "infrastructure"),
    trace(3, "model"),
    trace(4, "product", false),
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

const history: string[] = [];
for (let i = 0; i < 3; i++) {
  const round = `full-fixture-${i}`;
  const path = resolve(workspace, `${round}.json`);
  const folder = resolve(workspace, round);
  const fullReport = resolve(workspace, `${round}-report.json`);
  await json(input, {
    ...request,
    round,
    mode: "full",
    protocol: { ...request.protocol, delayScale: 1 },
  });
  await run(["plan", "--input", input, "--out", path]);
  const fullPlan = await read<Plan>(path);
  await json(fullReport, {
    round,
    results: rows,
    planDigest: fullPlan.digest,
    iterationLatencyMs: 1000,
  });
  await run([
    "analyze",
    "--plan",
    path,
    "--report",
    fullReport,
    "--state",
    resolve(workspace, `${round}-state.json`),
    "--out",
    folder,
    ...history.flatMap((item) => ["--history", item]),
  ]);
  history.push(resolve(folder, "analysis.json"));
}
const plateau = await read<Analysis>(history[2]);
assert.equal(plateau.stop.recommendation, "plateau_candidate");
assert.equal(plateau.complete, true);
const partialReport = resolve(workspace, "partial-report.json");
await json(partialReport, {
  round: "full-fixture-2",
  results: rows.slice(0, 2),
  planDigest: (await read<Plan>(resolve(workspace, "full-fixture-2.json")))
    .digest,
  iterationLatencyMs: 1000,
});
await run([
  "analyze",
  "--plan",
  resolve(workspace, "full-fixture-2.json"),
  "--report",
  partialReport,
  "--state",
  resolve(workspace, "partial-state.json"),
  "--out",
  resolve(workspace, "partial"),
  ...history.slice(0, 2).flatMap((item) => ["--history", item]),
]);
assert.equal(
  (await read<Analysis>(resolve(workspace, "partial/analysis.json"))).stop
    .recommendation,
  "await_complete_round",
);
await run([
  "analyze",
  "--plan",
  resolve(workspace, "full-fixture-2.json"),
  "--report",
  resolve(workspace, "full-fixture-2-report.json"),
  "--state",
  resolve(workspace, "partial-state.json"),
  "--out",
  resolve(workspace, "resumed"),
]);
assert.equal(
  (await read<State>(resolve(workspace, "partial-state.json"))).completedTasks
    .length,
  15,
);
await run(
  [
    "analyze",
    "--plan",
    resolve(workspace, "full-fixture-2.json"),
    "--report",
    partialReport,
    "--state",
    resolve(workspace, "partial-state.json"),
    "--out",
    resolve(workspace, "lost-completion"),
  ],
  false,
);
checks.push(
  "complete comparable full rounds establish only a plateau candidate; partial rounds cannot",
);

async function variant(
  name: string,
  requestPatch: Record<string, unknown>,
  reportPatch: Record<string, unknown> = {},
  earlier = history.slice(0, 2),
) {
  const variantPlan = resolve(workspace, `${name}-plan.json`);
  const variantReport = resolve(workspace, `${name}-report.json`);
  await json(input, {
    ...request,
    mode: "full",
    protocol: { ...request.protocol, delayScale: 1 },
    ...requestPatch,
    round: name,
  });
  await run(["plan", "--input", input, "--out", variantPlan]);
  const planned = await read<Plan>(variantPlan);
  await json(variantReport, {
    round: name,
    planDigest: planned.digest,
    results: rows,
    iterationLatencyMs: 1000,
    ...reportPatch,
  });
  await run([
    "analyze",
    "--plan",
    variantPlan,
    "--report",
    variantReport,
    "--state",
    resolve(workspace, `${name}-state.json`),
    "--out",
    resolve(workspace, name),
    ...earlier.flatMap((item) => ["--history", item]),
  ]);
  return read<Analysis>(resolve(workspace, name, "analysis.json"));
}
assert.equal(
  (
    await variant("incompatible", {
      protocol: {
        ...request.protocol,
        delayScale: 1,
        environment: "different-image",
      },
    })
  ).stop.recommendation,
  "continue",
);
assert.equal(
  (await variant("no-latency", {}, { iterationLatencyMs: undefined })).stop
    .recommendation,
  "continue",
);
assert.equal(
  (await variant("unattested", {}, { planDigest: undefined })).stop
    .recommendation,
  "continue",
);
assert.equal(
  (
    await variant(
      "budget",
      { limits: { ...request.limits, maxRounds: 1 } },
      {},
      [],
    )
  ).stop.recommendation,
  "stop_budget",
);
const regressedRows = rows.map((row, i) =>
  i === 0 ? { ...row, score: 0, outcome: "wrong_result" } : row,
);
assert.equal(
  (await variant("regression", {}, { results: regressedRows })).stop
    .recommendation,
  "review_regressions",
);
checks.push(
  "incompatible protocol, missing timings/provenance, budgets and hidden regressions cannot yield plateau",
);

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
await run(
  [
    "analyze",
    "--plan",
    resolve(workspace, "full-fixture-2.json"),
    "--report",
    resolve(workspace, "full-fixture-2-report.json"),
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
