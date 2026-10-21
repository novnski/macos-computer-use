// Plateau, budget and partial-round E2E scenarios share the real CLI harness and artifact.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import type {
  Analysis,
  Plan,
  Request,
  Row,
  State,
} from "../eval/lib/iteration.js";

export async function verifyStopping({
  workspace,
  input,
  request,
  rows,
  run,
  read,
  json,
  checks,
}: {
  workspace: string;
  input: string;
  request: Request;
  rows: Row[];
  run: (args: string[], ok?: boolean) => Promise<unknown>;
  read: <T>(path: string) => Promise<T>;
  json: (path: string, value: unknown) => Promise<void>;
  checks: string[];
}): Promise<string[]> {
  if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
    throw new Error("benchmark-iteration E2E runs in the test VM only");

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
  assert.ok(Math.abs((plateau.scores[0].wilson95?.[0] ?? 0) - 0.7961) < 0.0001);
  assert.ok(Math.abs((plateau.scores[0].wilson95?.[1] ?? 0) - 1) < 1e-12);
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
        "unspecified-mode",
        {},
        { schemaVersion: 2, modes: ["unspecified"] },
      )
    ).attested,
    false,
  );
  assert.equal(
    (
      await variant("different-thresholds", {
        plateau: { ...request.plateau, minScoreGain: 0.5 },
      })
    ).stop.recommendation,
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
  return history;
}
