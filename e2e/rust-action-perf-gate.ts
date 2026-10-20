// VM action timing gate. Usage:
//   bun e2e/rust-action-perf-gate.ts --baseline <fresh-main/result.json> --candidate <fresh-branch/result.json> \
//     --expected-baseline-commit <sha> --expected-candidate-commit <sha> [--require-dist-change]
// Both runs must be complete, from the same VM, and no more than four hours old.
import { readFile, writeFile } from "node:fs/promises";

export const actionPerfVersion = 5;
export const actionPerfScenarios = [
  "immediate",
  "unchanged",
  "delayed",
  "hung-first",
  "hung-later",
] as const;
export type ScenarioName = (typeof actionPerfScenarios)[number];
export type PerfSample = {
  scenario: ScenarioName;
  iteration: number;
  warmup: boolean;
  ok: boolean;
  wallMs: number | null;
  dispatchMs: number | null;
  settleMs: number | null;
  effectKind: string | null;
  effectSettled: boolean | null;
  requiresObservation: boolean | null;
  hasAuthority: boolean;
  postReadError: string | null;
  outcome: "passed" | "failed" | "blocked";
  fixture: {
    mode: string;
    generationBefore: number | null;
    generationAfter: number | null;
    visibleGeneration: number | null;
    delivery: string[];
    exactlyOnce: boolean;
    successorReads: number | null;
    readPasses: number | null;
    hungReads: number | null;
    hungCompleted: number | null;
    hungDurationMs: number | null;
  };
  error?: string;
};
export type PerfResult = {
  version: number;
  suite: "rust-action-perf";
  outcome: "passed" | "failed" | "blocked";
  createdAt: string;
  metadata: {
    role: "main" | "candidate";
    git: { commit: string; branch: string; dirty: boolean };
    build: {
      manifestPath: "dist/rust-build-manifest.json";
      manifestSha256: string | null;
      manifestVersion: number | null;
      sourceCommit: string | null;
      sourceBranch: string | null;
      sourceDirty: boolean | null;
      wallMs: number | null;
      manifestProducts: Record<string, { sha256: string; bytes: number }>;
      products: Record<string, { sha256: string; bytes: number }>;
      verified: boolean;
      verificationError?: string;
    };
    vm: {
      id: string;
      hostname: string;
      os: string;
      build: string;
      arch: string;
    };
  };
  scenarios: ScenarioName[];
  samples: PerfSample[];
  summary: Record<
    string,
    {
      wallMs: Stats | null;
      dispatchMs: Stats | null;
      settleMs: Stats | null;
      faultCoverage?: { actualMeasured: number; safeCapMeasured: number };
    }
  >;
  failure?: string;
};
export type Stats = { n: number; p50: number; p95: number; max: number };
const numeric = (value: number | null): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const rounded = (n: number) => Math.round(n * 10) / 10;
export function stats(values: (number | null)[]): Stats | null {
  const valid = values.filter(numeric).sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const first = valid[0];
  if (first === undefined) return null;
  return {
    n: valid.length,
    p50: rounded(valid[Math.ceil(0.5 * valid.length) - 1] ?? first),
    p95: rounded(valid[Math.ceil(0.95 * valid.length) - 1] ?? first),
    max: rounded(valid.at(-1) ?? first),
  };
}

export function summarize(
  samples: PerfSample[],
  scenarios: readonly ScenarioName[],
) {
  return Object.fromEntries(
    scenarios.map((scenario) => {
      const measured = samples.filter(
        (sample) => sample.scenario === scenario && !sample.warmup,
      );
      return [
        scenario,
        {
          wallMs: stats(measured.map((sample) => sample.wallMs)),
          dispatchMs: stats(measured.map((sample) => sample.dispatchMs)),
          settleMs: stats(measured.map((sample) => sample.settleMs)),
          ...(scenario === "hung-later"
            ? {
                faultCoverage: {
                  actualMeasured: measured.filter(
                    (sample) => sample.ok && sample.fixture.hungCompleted === 1,
                  ).length,
                  safeCapMeasured: measured.filter(
                    (sample) =>
                      sample.ok &&
                      sample.fixture.hungCompleted === 0 &&
                      sample.fixture.readPasses === 1,
                  ).length,
                },
              }
            : {}),
        },
      ];
    }),
  ) as PerfResult["summary"];
}

const absoluteBudgets: Record<
  ScenarioName,
  { p50Min?: number; p95: number; max: number }
> = {
  immediate: { p95: 1150, max: 1300 },
  unchanged: { p95: 1700, max: 2000 },
  delayed: { p50Min: 600, p95: 1100, max: 1600 },
  "hung-first": { p95: 1700, max: 2000 },
  "hung-later": { p95: 1700, max: 2000 },
};
const actualHang = (row: PerfSample, later: boolean) =>
  row.fixture.hungCompleted === 1 &&
  row.fixture.hungReads === 1 &&
  (row.fixture.hungDurationMs ?? 0) >= 1_700 &&
  (row.fixture.readPasses ?? 0) >= (later ? 2 : 1);
const safeLaterCap = (row: PerfSample) =>
  row.fixture.hungCompleted === 0 &&
  row.fixture.hungReads === 0 &&
  row.fixture.hungDurationMs === 0 &&
  row.fixture.readPasses === 1;
function complete(result: PerfResult, role: "main" | "candidate"): string[] {
  const errors: string[] = [];
  if (
    result.version !== actionPerfVersion ||
    result.suite !== "rust-action-perf"
  )
    errors.push("unsupported result version or suite");
  if (result.outcome !== "passed") errors.push(`run outcome ${result.outcome}`);
  if (result.metadata?.build?.verified !== true)
    errors.push("selected checkout build manifest was not verified");
  if (result.metadata?.build?.manifestPath !== "dist/rust-build-manifest.json")
    errors.push("unexpected Rust build manifest path");
  if (result.metadata?.build?.manifestVersion !== 1)
    errors.push("unsupported Rust build manifest version");
  if (!/^[0-9a-f]{64}$/.test(result.metadata?.build?.manifestSha256 ?? ""))
    errors.push("Rust build manifest hash missing");
  if (result.metadata?.build?.sourceCommit !== result.metadata?.git?.commit)
    errors.push("build source commit differs from recorded commit");
  if (
    !result.metadata?.build?.sourceBranch ||
    result.metadata?.build?.sourceBranch !== result.metadata?.git?.branch
  )
    errors.push("build source branch differs from recorded branch");
  if (result.metadata?.build?.sourceDirty !== false)
    errors.push("build source was dirty");
  if (!numeric(result.metadata?.build?.wallMs ?? null))
    errors.push("host build duration is missing");
  for (const product of ["mcu-app", "mcu-server"])
    if (
      !/^[0-9a-f]{64}$/.test(
        result.metadata?.build?.products?.[product]?.sha256 ?? "",
      ) ||
      !Number.isSafeInteger(
        result.metadata?.build?.products?.[product]?.bytes,
      ) ||
      (result.metadata?.build?.products?.[product]?.bytes ?? 0) <= 0 ||
      result.metadata?.build?.products?.[product]?.bytes !==
        result.metadata?.build?.manifestProducts?.[product]?.bytes ||
      result.metadata?.build?.products?.[product]?.sha256 !==
        result.metadata?.build?.manifestProducts?.[product]?.sha256
    )
      errors.push(`${product} does not match Rust build manifest`);
  if (JSON.stringify(result.scenarios) !== JSON.stringify(actionPerfScenarios))
    errors.push("scenario list must include every required mode in order");
  for (const scenario of result.scenarios) {
    if (!actionPerfScenarios.includes(scenario))
      errors.push(`unknown scenario ${scenario}`);
    const rows = result.samples.filter(
      (sample) => sample.scenario === scenario,
    );
    if (rows.length !== 21 || rows.filter((row) => row.warmup).length !== 1)
      errors.push(
        `${scenario}: expected one warmup and 20 measured samples, got ${rows.length}`,
      );
    if (rows.some((row) => row.warmup !== (row.iteration === 0)))
      errors.push(`${scenario}: warmup must be iteration zero`);
    const iterations = rows.map((row) => row.iteration).sort((a, b) => a - b);
    if (
      JSON.stringify(iterations) !==
      JSON.stringify(Array.from({ length: 21 }, (_, i) => i))
    )
      errors.push(`${scenario}: missing or duplicate iteration`);
    if (
      rows.some(
        (row) =>
          !row.ok || row.outcome !== "passed" || !row.fixture.exactlyOnce,
      )
    )
      errors.push(
        `${scenario}: failed sample or missing physical delivery proof`,
      );
    if (rows.some((row) => !numeric(row.wallMs)))
      errors.push(`${scenario}: missing wall timing`);
    const measured = rows.filter((row) => !row.warmup);
    if (rows.some((row) => !numeric(row.dispatchMs)))
      errors.push(`${scenario}: missing dispatch timing`);
    if (
      scenario === "hung-first" &&
      rows.some((row) => !actualHang(row, false))
    )
      errors.push(`${scenario}: slow successor read was not verified`);
    if (scenario === "hung-later") {
      if (rows.some((row) => !actualHang(row, true) && !safeLaterCap(row)))
        errors.push(
          `${scenario}: neither later fault nor safe cap was verified`,
        );
      const actualMeasured = measured.filter(
        (row) => row.ok && actualHang(row, true),
      ).length;
      const safeCapMeasured = measured.filter(
        (row) => row.ok && safeLaterCap(row),
      ).length;
      const coverage = result.summary[scenario]?.faultCoverage;
      if (
        coverage?.actualMeasured !== actualMeasured ||
        coverage?.safeCapMeasured !== safeCapMeasured
      )
        errors.push(`${scenario}: fault coverage summary mismatch`);
      if (role === "candidate" && actualMeasured < 10)
        errors.push(
          `${scenario}: fewer than 10 of 20 measured samples exercised the later fault`,
        );
    }
    if (scenario !== "hung-first" && scenario !== "hung-later") {
      if (rows.some((row) => !numeric(row.settleMs)))
        errors.push(`${scenario}: missing settle timing`);
      if (stats(measured.map((row) => row.settleMs))?.n !== 20)
        errors.push(`${scenario}: settle statistics require 20 samples`);
    }
    if (role === "main") continue;
    if (scenario === "hung-first") {
      if (rows.some((row) => row.settleMs !== null))
        errors.push(`${scenario}: unhealthy sample reported settle timing`);
      if (
        rows.some(
          (row) =>
            row.hasAuthority ||
            row.requiresObservation !== true ||
            !row.postReadError ||
            row.effectKind !== null ||
            row.effectSettled !== null,
        )
      )
        errors.push(
          `${scenario}: unhealthy response authority contract failed`,
        );
    } else if (scenario === "hung-later") {
      if (
        rows.some(
          (row) =>
            row.hasAuthority ||
            row.requiresObservation !== true ||
            (actualHang(row, true)
              ? row.settleMs !== null ||
                !row.postReadError ||
                row.effectKind !== null ||
                row.effectSettled !== null
              : !safeLaterCap(row) ||
                !numeric(row.settleMs) ||
                row.postReadError !== null ||
                row.effectKind === null ||
                row.effectSettled !== false),
        )
      )
        errors.push(
          `${scenario}: later fault or safe cap authority contract failed`,
        );
    } else {
      if (
        scenario === "unchanged" &&
        rows.some(
          (row) =>
            row.hasAuthority ||
            row.requiresObservation !== true ||
            row.postReadError !== null ||
            (row.effectKind !== "changed" && row.effectKind !== "unchanged") ||
            row.effectSettled !== false,
        )
      )
        errors.push(
          `${scenario}: unchanged response authority contract failed`,
        );
      if (
        scenario !== "unchanged" &&
        rows.some(
          (row) =>
            !row.hasAuthority ||
            row.requiresObservation !== false ||
            row.postReadError !== null ||
            row.effectKind !== "changed" ||
            row.effectSettled !== true,
        )
      )
        errors.push(`${scenario}: changed response authority contract failed`);
    }
  }
  return errors;
}
function compare(
  candidate: PerfResult,
  baseline: PerfResult,
  expectedBaselineCommit: string,
  expectedCandidateCommit: string,
  requireDistChange: boolean,
) {
  const failures: string[] = [];
  const blocked: string[] = [];
  const baselineErrors = complete(baseline, "main");
  const candidateErrors = complete(candidate, "candidate");
  blocked.push(...baselineErrors.map((e) => `baseline: ${e}`));
  failures.push(...candidateErrors.map((e) => `candidate: ${e}`));
  if (baseline.metadata.role !== "main")
    blocked.push("baseline role must be main");
  if (candidate.metadata.role !== "candidate")
    blocked.push("candidate role must be candidate");
  if (baseline.metadata.git.commit !== expectedBaselineCommit)
    blocked.push("baseline commit does not match expected main commit");
  if (candidate.metadata.git.commit !== expectedCandidateCommit)
    blocked.push("candidate commit does not match expected candidate commit");
  const ageMs = 4 * 60 * 60 * 1000;
  const now = Date.now();
  for (const [label, result] of [
    ["baseline", baseline],
    ["candidate", candidate],
  ] as const) {
    const when = Date.parse(result.createdAt);
    if (!Number.isFinite(when) || when > now + 60_000 || now - when > ageMs)
      blocked.push(`${label} must be fresh (within four hours)`);
  }
  if (
    baseline.metadata.vm.id !== candidate.metadata.vm.id ||
    baseline.metadata.vm.os !== candidate.metadata.vm.os ||
    baseline.metadata.vm.build !== candidate.metadata.vm.build ||
    baseline.metadata.vm.arch !== candidate.metadata.vm.arch
  )
    blocked.push(
      "baseline and candidate must come from the same VM and OS build",
    );
  if (baseline.metadata.git.commit === candidate.metadata.git.commit)
    blocked.push("baseline and candidate commits are identical");
  if (baseline.metadata.git.dirty || candidate.metadata.git.dirty)
    blocked.push("both benchmark commits must be clean");
  if (
    requireDistChange &&
    ["mcu-app", "mcu-server"].every(
      (product) =>
        baseline.metadata.build.products?.[product]?.sha256 ===
        candidate.metadata.build.products?.[product]?.sha256,
    )
  )
    blocked.push(
      "candidate and main have identical mcu-app and mcu-server builds",
    );
  if (
    JSON.stringify(baseline.scenarios) !== JSON.stringify(candidate.scenarios)
  )
    blocked.push("baseline and candidate scenario sets differ");
  const relativeAllowed = blocked.length === 0 && candidateErrors.length === 0;
  const candidateSummary = summarize(candidate.samples, candidate.scenarios);
  const baselineSummary = relativeAllowed
    ? summarize(baseline.samples, baseline.scenarios)
    : {};
  for (const scenario of candidate.scenarios) {
    const current = candidateSummary[scenario];
    const previous = baselineSummary[scenario];
    const budget = absoluteBudgets[scenario];
    if (!current?.wallMs || !budget) {
      failures.push(`${scenario}: no candidate wall stats or budget`);
      continue;
    }
    if (current.wallMs.n !== 20)
      failures.push(`${scenario}: wall statistics require 20 samples`);
    if (
      current.wallMs.p95 > budget.p95 ||
      current.wallMs.max > budget.max ||
      (budget.p50Min !== undefined && current.wallMs.p50 < budget.p50Min)
    )
      failures.push(
        `${scenario}: absolute wall budget (p50 ${current.wallMs.p50}, p95 ${current.wallMs.p95}, max ${current.wallMs.max})`,
      );
    if (current.dispatchMs?.n !== 20)
      failures.push(
        `${scenario}: candidate dispatch timing requires 20 samples`,
      );
    if (!relativeAllowed) continue;
    if (previous?.wallMs?.n !== 20) {
      blocked.push(`${scenario}: baseline wall statistics unavailable`);
      continue;
    }
    if (
      current.wallMs.p50 > previous.wallMs.p50 + 30 ||
      current.wallMs.p95 > previous.wallMs.p95 + 75
    )
      failures.push(
        `${scenario}: settled wall regression (p50 +${rounded(current.wallMs.p50 - previous.wallMs.p50)}, p95 +${rounded(current.wallMs.p95 - previous.wallMs.p95)})`,
      );
    if (current.dispatchMs?.n !== 20) continue;
    if (previous.dispatchMs?.n !== 20) {
      blocked.push(`${scenario}: baseline dispatch timing requires 20 samples`);
      continue;
    }
    if (
      current.dispatchMs.p50 > previous.dispatchMs.p50 + 10 ||
      current.dispatchMs.p95 > previous.dispatchMs.p95 + 25
    )
      failures.push(
        `${scenario}: dispatch regression (p50 +${rounded(current.dispatchMs.p50 - previous.dispatchMs.p50)}, p95 +${rounded(current.dispatchMs.p95 - previous.dispatchMs.p95)})`,
      );
    if (
      current.settleMs?.n === 20 &&
      previous.settleMs?.n === 20 &&
      (current.settleMs.p50 > previous.settleMs.p50 + 30 ||
        current.settleMs.p95 > previous.settleMs.p95 + 75)
    )
      failures.push(
        `${scenario}: settle regression (p50 +${rounded(current.settleMs.p50 - previous.settleMs.p50)}, p95 +${rounded(current.settleMs.p95 - previous.settleMs.p95)})`,
      );
  }
  return {
    outcome: failures.length ? "failed" : blocked.length ? "blocked" : "passed",
    failures,
    blocked,
  } as const;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => args[args.indexOf(`--${name}`) + 1];
  const baselinePath = flag("baseline");
  const candidatePath = flag("candidate");
  const expectedBaselineCommit = flag("expected-baseline-commit");
  const expectedCandidateCommit = flag("expected-candidate-commit");
  if (
    !baselinePath ||
    !candidatePath ||
    baselinePath.startsWith("--") ||
    candidatePath.startsWith("--") ||
    !expectedBaselineCommit ||
    !expectedCandidateCommit ||
    !/^[0-9a-f]{40,64}$/i.test(expectedBaselineCommit) ||
    !/^[0-9a-f]{40,64}$/i.test(expectedCandidateCommit)
  )
    throw new Error(
      "usage: bun e2e/rust-action-perf-gate.ts --baseline MAIN/result.json --candidate CANDIDATE/result.json --expected-baseline-commit SHA --expected-candidate-commit SHA [--require-dist-change] [--out gate.json]",
    );
  const baseline = JSON.parse(
    await readFile(baselinePath, "utf8"),
  ) as PerfResult;
  const candidate = JSON.parse(
    await readFile(candidatePath, "utf8"),
  ) as PerfResult;
  const verdict = compare(
    candidate,
    baseline,
    expectedBaselineCommit,
    expectedCandidateCommit,
    args.includes("--require-dist-change"),
  );
  const output = {
    version: actionPerfVersion,
    suite: "rust-action-perf-gate",
    ...verdict,
    baseline: baselinePath,
    candidate: candidatePath,
    baselineCommit: baseline.metadata.git.commit,
    candidateCommit: candidate.metadata.git.commit,
    expectedBaselineCommit,
    expectedCandidateCommit,
    requireDistChange: args.includes("--require-dist-change"),
  };
  const out = flag("out");
  if (out && !out.startsWith("--"))
    await writeFile(out, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify(output));
  if (verdict.outcome !== "passed") process.exitCode = 1;
}
