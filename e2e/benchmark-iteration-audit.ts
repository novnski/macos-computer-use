// Failure contracts for the final audit, specified before the corresponding fixes:
// - A terminal runner failure cannot leave a passed row in the valid population.
// - Lost telemetry requests attention, without inventing a cause or invalid score.
// - Legacy error labels may contain secrets even when they look like identifiers.
// - Metadata rendered as Markdown must not embed remote images or raw HTML.
// - Distinct phase/code tuples cannot collapse into one UNSENT issue.
// - A checkpoint must agree with its pinned analysis and retained attention events.
// - An incomplete UTF-8 watcher tail cannot prevent consuming complete preceding lines.
// - Checkpoints cannot replace bundle artifacts or publish into the temporary lock.
// - Baseline pairing excludes trace-invalid rows; latency recovery is not plateau.
// - Imported plans must obey canary caps and target/canary separation even with a valid digest.
// - An unreachable runner/infrastructure row still requires inspection and prevents plateau.
// - Overlapping invalid/unreachable categories cannot subtract a row twice from valid scores.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Analysis,
  digest,
  type Plan,
  type Request,
  type Row,
  type State,
  type Trace,
} from "../eval/lib/iteration.js";

export async function verifyAudit({
  workspace,
  request,
  rows,
  run,
  read,
  json,
  checks,
}: {
  workspace: string;
  request: Request;
  rows: Row[];
  run: (args: string[], ok?: boolean) => Promise<unknown>;
  read: <T>(path: string) => Promise<T>;
  json: (path: string, value: unknown) => Promise<void>;
  checks: string[];
}) {
  if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
    throw new Error("benchmark-iteration E2E runs in the test VM only");

  const trace = (index: number, patch: Partial<Trace> = {}): Trace => ({
    family: rows[index].family,
    task: rows[index].task,
    requestId: `audit-request-${index}`,
    layer: "infrastructure",
    phase: "execute",
    code: "process_lost",
    status: "error",
    terminal: true,
    artifact: `episodes/${rows[index].task}/trace.jsonl:1`,
    ...patch,
  });
  async function round(
    name: string,
    latency: number,
    traces: Trace[] = [],
    results = rows,
    history: string[] = [],
    previous?: string,
  ) {
    const input = resolve(workspace, `${name}-request.json`);
    const planPath = resolve(workspace, `${name}-plan.json`);
    const report = resolve(workspace, `${name}-report.json`);
    const state = resolve(workspace, `${name}-state.json`);
    const folder = resolve(workspace, name);
    const tracePath = resolve(workspace, `${name}-traces.jsonl`);
    await json(input, {
      ...request,
      round: name,
      mode: "full",
      protocol: { ...request.protocol, delayScale: 1 },
    });
    await run([
      "plan",
      "--input",
      input,
      "--out",
      planPath,
      ...(previous ? ["--previous", previous] : []),
    ]);
    const plan = await read<Plan>(planPath);
    await json(report, {
      round: name,
      modes: ["full"],
      planDigest: plan.digest,
      iterationLatencyMs: latency,
      results,
    });
    await writeFile(
      tracePath,
      traces.map((row) => JSON.stringify(row)).join("\n"),
    );
    const args = [
      "analyze",
      "--plan",
      planPath,
      "--report",
      report,
      "--traces",
      tracePath,
      "--state",
      state,
      "--out",
      folder,
      ...history.flatMap((file) => ["--history", file]),
    ];
    await run(args);
    const analysis = resolve(folder, "analysis.json");
    return {
      args,
      analysis,
      result: await read<Analysis>(analysis),
      planPath,
      report,
      state,
    };
  }

  const passed = await round("audit-passed-terminal", 1000, [trace(0)]);
  assert.equal(passed.result.scores[0].passed, rows.length);
  assert.equal(passed.result.scores[0].invalid, 1);
  assert.equal(passed.result.scores[0].validPassed, rows.length - 1);
  assert.equal(
    passed.result.validTasks.includes(`${rows[0].family}/${rows[0].task}`),
    false,
  );
  assert.equal(passed.result.stop.recommendation, "stop_for_infrastructure");

  const diagnostic = await round("audit-ingestion", 1000, [
    trace(0, {
      layer: "runner",
      phase: "trace_ingestion",
      code: "trace_events_dropped",
      terminal: false,
    }),
  ]);
  assert.equal(
    diagnostic.result.stop.recommendation,
    "stop_for_infrastructure",
  );
  assert.equal(diagnostic.result.traceAlerts.length, 1);
  assert.equal(diagnostic.result.scores[0].invalid, 0);
  assert.equal(diagnostic.result.triage.length, 0);
  checks.push(
    "terminal evidence excludes passed rows; ingestion loss requests noncausal attention",
  );

  const importedPlan = resolve(workspace, "audit-imported-plan.json");
  const smokeInput = resolve(workspace, "audit-imported-request.json");
  await json(smokeInput, { ...request, round: "audit-imported-plan" });
  await run(["plan", "--input", smokeInput, "--out", importedPlan]);
  const savedPlan = await read<Plan>(importedPlan);
  const { digest: _digest, ...savedBody } = savedPlan;
  for (const patch of [
    {
      tasks: rows.map((row) => `${row.family}/${row.task}`),
      targetTasks: rows.slice(0, 4).map((row) => `${row.family}/${row.task}`),
      canaryTasks: rows.slice(4).map((row) => `${row.family}/${row.task}`),
    },
    { canaryTasks: savedPlan.targetTasks },
    {
      commands: savedPlan.commands.map((command) => ({
        ...command,
        execution: "automatic",
      })),
    },
  ]) {
    const body = { ...savedBody, ...patch };
    const invalidPlan = resolve(workspace, "audit-invalid-imported-plan.json");
    await json(invalidPlan, { ...body, digest: digest(body) });
    await run(["commands", "--plan", invalidPlan], false);
  }
  checks.push(
    "imported plans enforce canary caps, disjoint selection and manual-only commands",
  );

  const failures = rows.map((row, i) =>
    i < 2
      ? {
          ...row,
          outcome: "wrong_result",
          score: 0,
          errors: { "sk-proj-PRIVATE_METADATA_SENTINEL": 1 },
        }
      : row,
  );
  const grouped = await round(
    "audit-issue-tuples",
    1000,
    [
      trace(0, { layer: "product", phase: "a/b", code: "c" }),
      trace(1, {
        layer: "product",
        phase: "a",
        code: "b/c",
        expected:
          '![REMOTE_IMAGE](https://example.invalid/image.png) <img src="https://example.invalid/html.png">',
      }),
    ],
    failures,
  );
  assert.equal(grouped.result.issues.length, 2);
  assert.equal(new Set(grouped.result.issues.map((issue) => issue.id)).size, 2);
  assert.ok(grouped.result.issues.every((issue) => issue.status === "UNSENT"));
  const renderedIssues = await readFile(
    resolve(workspace, "audit-issue-tuples/issues.md"),
    "utf8",
  );
  assert.equal(renderedIssues.includes("![REMOTE_IMAGE]"), false);
  assert.doesNotMatch(renderedIssues, /(?<!\\)<img\b/);
  for (const name of [
    "analysis.json",
    "issues.json",
    "issues.md",
    "dashboard.md",
  ])
    assert.equal(
      (
        await readFile(resolve(workspace, "audit-issue-tuples", name), "utf8")
      ).includes("PRIVATE_METADATA_SENTINEL"),
      false,
    );
  checks.push(
    "UNSENT issue grouping uses distinct tuples, omits legacy error labels and escapes active Markdown",
  );

  const originalState = await read<State>(passed.state);
  for (const patch of [
    { completedTasks: originalState.completedTasks.slice(1) },
    { status: "planned" },
    { attention: false },
  ]) {
    await json(passed.state, { ...originalState, ...patch });
    await run(
      ["status", "--plan", passed.planPath, "--state", passed.state],
      false,
    );
  }
  await json(passed.state, originalState);
  const watcher = resolve(workspace, "audit-watch.log");
  await writeFile(watcher, "EVENT problem: inspect\n");
  await run([
    "events",
    "--plan",
    passed.planPath,
    "--state",
    passed.state,
    "--log",
    watcher,
  ]);
  const watched = await read<State>(passed.state);
  await json(passed.state, { ...watched, events: [{}] });
  await run(
    ["status", "--plan", passed.planPath, "--state", passed.state],
    false,
  );
  await json(passed.state, watched);
  checks.push(
    "checkpoint completion, status, attention and event schemas must agree with pinned evidence",
  );

  const unicodeLog = resolve(workspace, "audit-partial-utf8.log");
  const prefix = Buffer.from("EVENT progress: complete\n");
  await writeFile(
    unicodeLog,
    Buffer.concat([
      prefix,
      Buffer.from("EVENT heartbeat: "),
      Buffer.from([0xcf]),
    ]),
  );
  await run([
    "events",
    "--plan",
    passed.planPath,
    "--state",
    passed.state,
    "--log",
    unicodeLog,
  ]);
  assert.equal(
    (await read<State>(passed.state)).cursors[unicodeLog].bytes,
    prefix.length,
  );
  await writeFile(
    unicodeLog,
    Buffer.concat([await readFile(unicodeLog), Buffer.from([0x80, 0x0a])]),
  );
  await run([
    "events",
    "--plan",
    passed.planPath,
    "--state",
    passed.state,
    "--log",
    unicodeLog,
  ]);
  assert.equal((await read<State>(passed.state)).events.at(-1)?.detail, "π");
  checks.push(
    "watcher ingestion waits for an incomplete UTF-8 tail without dropping complete lines",
  );

  const analyzeWithPaths = async (out: string, state: string) => {
    await run(
      [
        "analyze",
        "--plan",
        passed.planPath,
        "--report",
        passed.report,
        "--state",
        state,
        "--out",
        out,
      ],
      false,
    );
    assert.equal(existsSync(resolve(out, "manifest.json")), false);
  };
  for (const name of ["analysis.json", "manifest.json"]) {
    const out = resolve(workspace, `audit-collision-${name}`);
    await analyzeWithPaths(out, resolve(out, name));
  }
  const samePath = resolve(workspace, "audit-state-is-output");
  await analyzeWithPaths(samePath, samePath);
  const lockState = resolve(workspace, "audit-lock-state.json");
  await analyzeWithPaths(`${lockState}.lock/analysis`, lockState);
  const realOut = resolve(workspace, "audit-real-out");
  const aliasOut = resolve(workspace, "audit-alias-out");
  await mkdir(realOut);
  await symlink(realOut, aliasOut);
  await analyzeWithPaths(realOut, resolve(aliasOut, "analysis.json"));
  const symlinkBundle = resolve(workspace, "audit-symlink-bundle");
  await mkdir(symlinkBundle);
  await symlink(passed.analysis, resolve(symlinkBundle, "analysis.json"));
  const symlinkArgs = [...passed.args];
  symlinkArgs[symlinkArgs.indexOf("--state") + 1] = resolve(
    workspace,
    "audit-symlink-state.json",
  );
  symlinkArgs[symlinkArgs.indexOf("--out") + 1] = symlinkBundle;
  await run(symlinkArgs, false);
  assert.equal(existsSync(resolve(symlinkBundle, "manifest.json")), false);
  checks.push(
    "output and checkpoint collisions, including directory aliases and lock descendants, fail before publication",
  );

  const baselinePair = await round(
    "audit-baseline-pair",
    1000,
    [],
    failures,
    [passed.analysis],
    passed.report,
  );
  assert.equal(baselinePair.result.comparison.comparable, true);
  assert.equal(baselinePair.result.comparison.paired, rows.length - 1);
  assert.deepEqual(baselinePair.result.comparison.regressed, [
    `${rows[1].family}/${rows[1].task}`,
  ]);
  const first = await round("audit-latency-first", 1000);
  const slower = await round("audit-latency-slower", 2000, [], rows, [
    first.analysis,
  ]);
  const recovered = await round("audit-latency-recovered", 1500, [], rows, [
    first.analysis,
    slower.analysis,
  ]);
  assert.equal(recovered.result.stop.recommendation, "continue");
  checks.push(
    "baseline pairs exclude trace-invalid rows and meaningful latency recovery prevents plateau",
  );

  const unreachableRows = rows.map((row, index) =>
    index < 3 ? { ...row, outcome: "unreachable", score: 0 } : row,
  );
  const invalidUnreachable = await round(
    "audit-unreachable-invalid",
    1000,
    [],
    unreachableRows.map((row, index) =>
      index < 2
        ? {
            ...row,
            classification:
              index === 0 ? ("runner" as const) : ("infrastructure" as const),
          }
        : row,
    ),
  );
  assert.equal(invalidUnreachable.result.scores[0].invalid, 2);
  assert.equal(invalidUnreachable.result.scores[0].unreachable, 3);
  assert.equal(invalidUnreachable.result.scores[0].valid, rows.length - 3);
  assert.equal(invalidUnreachable.result.scores[0].validRate, 1);
  assert.equal(
    invalidUnreachable.result.stop.recommendation,
    "stop_for_infrastructure",
  );
  assert.equal((await read<State>(invalidUnreachable.state)).attention, true);
  const cleanSecond = await round(
    "audit-unreachable-second",
    1000,
    [],
    unreachableRows,
    [invalidUnreachable.analysis],
  );
  const cleanThird = await round(
    "audit-unreachable-third",
    1000,
    [],
    unreachableRows,
    [invalidUnreachable.analysis, cleanSecond.analysis],
  );
  assert.equal(cleanThird.result.stop.recommendation, "continue");
  checks.push(
    "unreachable invalid rows request attention, prevent historical plateau and leave valid denominators unduplicated",
  );
}
