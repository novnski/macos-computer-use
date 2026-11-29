// Shared staging/evidence contract. Importing this file cannot launch an app or capture pixels.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export const roles = ["baseline", "candidate"] as const;
export type Role = (typeof roles)[number];
export const products = ["mcu-server", "mcu-app", "mcu-substitution-guard"];
export const sources = [
  "bun.lock",
  "package.json",
  "e2e/rust-capture-perf.ts",
  "e2e/rust-capture-perf-protocol.ts",
  "e2e/rust-capture-perf-report.ts",
  "eval/lib/offline-native.ts",
  "scripts/mcu-dev",
  "crates/mcu-dev/src/capture_report.rs",
  "crates/mcu-dev/src/offline_data.rs",
  "crates/mcu-dev/src/eval_report/js.rs",
  "dist/mcu-dev",
  "e2e/rust-capture-perf-contract.ts",
  "e2e/CapturePerfProbe.swift",
  "e2e/CapturePrivacyFixture.swift",
  "e2e/PixelProbe.swift",
  "e2e/rust-capture-pixels.ts",
  "e2e/rust-capture-readiness.ts",
  "e2e/focus-guard.ts",
  "e2e/sign.ts",
  "scripts/stage-rust-capture-perf.ts",
  "scripts/build.ts",
];
export const protocol = {
  version: 2,
  rounds: 2,
  warmupPairsPerRound: 3,
  measuredPairsPerRound: 20,
  noiseFraction: 0.05,
  maxPlanAgeMs: 4 * 3600_000,
  maxRunMs: 15 * 60_000,
} as const;
export type Digest = { sha256: string; bytes: number };
export type SourceSnapshot = {
  commit: string;
  tree: string;
  branch: string;
  dirty: boolean;
};
export type Build = {
  source: { commit: string; tree: string; branch: string };
  checkout: string;
  manifest: {
    version: number;
    sourceCommit: string;
    sourceTree: string;
    sourceBranch: string;
    sourceDirty: boolean;
    sourceProvenance: { before: SourceSnapshot; after: SourceSnapshot };
    producer: Digest;
    wallMs: number;
    products: Record<string, Digest>;
  };
  manifestDigest: Digest;
  products: Record<string, Digest>;
};
export type Plan = {
  suite: "rust-capture-perf";
  runId: string;
  createdAt: string;
  target: { name: string; bootSessionUuid: string };
  protocol: typeof protocol;
  harness: { commit: string; tree: string; sources: Record<string, Digest> };
  builds: Record<Role, Build>;
};
export type Usage = {
  pid: number;
  executable: string;
  processStart: string;
  residentBytes: number;
  footprintBytes: number;
  lifetimeMaxFootprintBytes: number;
  packageIdleWakeups: number;
  interruptWakeups: number;
  userTimeNs: number;
  systemTimeNs: number;
};
export type Sample = {
  sequence: number;
  role: Role;
  round: number;
  pair: number;
  warmup: boolean;
  startedAt: string;
  startOffsetMs: number;
  wallMs?: number;
  textBytes?: number;
  nonImageReplyBytes?: number;
  pngBytes?: number;
  pixelEvidence?: string;
  metadata?: unknown;
  load: number[];
  before?: Usage;
  after?: Usage;
  ok: boolean;
  error?: string;
};
export type Result = {
  suite: "rust-capture-perf";
  version: 1;
  outcome: "passed" | "failed" | "blocked";
  runId: string;
  startedAt: string;
  finishedAt?: string;
  vm: Record<string, string>;
  plan?: Plan;
  planDigest?: Digest;
  fixture?: Record<string, unknown>;
  processAttribution: Record<string, unknown>;
  samples: Sample[];
  gate?: ReturnType<typeof evaluate>;
  errors: string[];
};

export async function digest(path: string): Promise<Digest> {
  const data = await readFile(path);
  return {
    sha256: createHash("sha256").update(data).digest("hex"),
    bytes: data.length,
  };
}
export async function sourceDigests(root: string) {
  return Object.fromEntries(
    await Promise.all(
      sources.map(async (path) => [path, await digest(resolve(root, path))]),
    ),
  );
}
export async function verifyBuild(
  directory: string,
  build: Pick<Build, "source" | "manifest" | "manifestDigest" | "products">,
  commit: string,
) {
  const manifestPath = resolve(directory, "dist/rust-build-manifest.json");
  assert.deepEqual(
    await digest(manifestPath),
    build.manifestDigest,
    "build manifest changed",
  );
  const manifest: Build["manifest"] = JSON.parse(
    await readFile(manifestPath, "utf8"),
  );
  assert.deepEqual(manifest, build.manifest);
  assert.equal(manifest.version, 1);
  assert.match(commit, /^[0-9a-f]{40,64}$/);
  assert.ok(
    manifest.sourceProvenance,
    "missing pre/post build source provenance",
  );
  const { before, after } = manifest.sourceProvenance;
  assert.ok(before && after, "missing pre/post build source provenance");
  assert.deepEqual(before, after, "source changed during build");
  assert.equal(
    before.dirty,
    false,
    "build source was dirty before compilation",
  );
  assert.equal(after.dirty, false, "build source was dirty after compilation");
  assert.equal(before.commit, commit, "build source commit proof mismatch");
  assert.match(before.tree, /^[0-9a-f]{40,64}$/);
  assert.equal(
    before.tree,
    build.source.tree,
    "build source tree proof mismatch",
  );
  assert.equal(
    manifest.sourceTree,
    before.tree,
    "manifest source tree proof mismatch",
  );
  assert.equal(
    manifest.sourceBranch,
    before.branch,
    "manifest source branch proof mismatch",
  );
  assert.ok(manifest.producer?.bytes > 0, "missing build producer digest");
  assert.match(manifest.producer.sha256, /^[0-9a-f]{64}$/);
  assert.equal(
    manifest.sourceCommit,
    commit,
    "manifest identifies unexpected source commit",
  );
  assert.equal(
    manifest.sourceDirty,
    false,
    "build must come from clean source",
  );
  assert.ok(
    typeof manifest.sourceBranch === "string" &&
      manifest.sourceBranch.length > 0,
  );
  assert.ok(Number.isFinite(manifest.wallMs) && manifest.wallMs >= 0);
  for (const binary of products) {
    const actual = await digest(resolve(directory, "dist", binary));
    assert.ok(actual.bytes > 0);
    assert.deepEqual(
      actual,
      manifest.products[binary],
      `${binary} does not match build manifest`,
    );
    assert.deepEqual(
      actual,
      build.products[binary],
      `${binary} does not match staged plan`,
    );
  }
}
export async function atomicJson(path: string, value: unknown) {
  const pending = `${path}.${process.pid}.pending`;
  await writeFile(pending, `${JSON.stringify(value, null, 2)}\n`, {
    flag: "wx",
  });
  await rename(pending, path);
}
export function stats(values: number[]) {
  assert.ok(
    values.length > 0 && values.every((n) => Number.isFinite(n) && n >= 0),
    "missing or invalid metrics",
  );
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1) as number,
  };
}
export function evaluate(samples: Sample[]) {
  assert.equal(
    samples.length,
    protocol.rounds *
      (protocol.warmupPairsPerRound + protocol.measuredPairsPerRound) *
      2,
    "incomplete live sample matrix",
  );
  for (const [index, sample] of samples.entries()) {
    const pairs = protocol.warmupPairsPerRound + protocol.measuredPairsPerRound;
    const round = Math.floor(index / (pairs * 2));
    const pair = Math.floor((index % (pairs * 2)) / 2);
    const role = roles[(index % 2) ^ (round % 2)];
    assert.ok(
      sample.ok &&
        sample.sequence === index &&
        sample.round === round &&
        sample.pair === pair &&
        sample.role === role &&
        typeof sample.pixelEvidence === "string" &&
        sample.warmup === pair < protocol.warmupPairsPerRound,
      "invalid/interrupted alternation",
    );
  }
  const summary = Object.fromEntries(
    roles.map((role) => {
      const rows = samples.filter((s) => s.role === role && !s.warmup);
      return [
        role,
        {
          wallMs: stats(rows.map((s) => s.wallMs as number)),
          roundP50: [0, 1].map(
            (round) =>
              stats(
                rows
                  .filter((s) => s.round === round)
                  .map((s) => s.wallMs as number),
              ).p50,
          ),
          textBytes: stats(rows.map((s) => s.textBytes as number)),
          nonImageReplyBytes: stats(
            rows.map((s) => s.nonImageReplyBytes as number),
          ),
          residentBytes: stats(
            rows.flatMap((s) => [
              s.before?.residentBytes as number,
              s.after?.residentBytes as number,
            ]),
          ),
          footprintBytes: stats(
            rows.flatMap((s) => [
              s.before?.footprintBytes as number,
              s.after?.footprintBytes as number,
            ]),
          ),
          lifetimeMaxFootprintBytes: stats(
            rows.map((s) => s.after?.lifetimeMaxFootprintBytes as number),
          ),
          packageIdleWakeups: stats(
            rows.map(
              (s) =>
                (s.after?.packageIdleWakeups as number) -
                (s.before?.packageIdleWakeups as number),
            ),
          ),
          interruptWakeups: stats(
            rows.map(
              (s) =>
                (s.after?.interruptWakeups as number) -
                (s.before?.interruptWakeups as number),
            ),
          ),
        },
      ];
    }),
  ) as Record<
    Role,
    {
      wallMs: ReturnType<typeof stats>;
      roundP50: number[];
      textBytes: ReturnType<typeof stats>;
      nonImageReplyBytes: ReturnType<typeof stats>;
      residentBytes: ReturnType<typeof stats>;
      footprintBytes: ReturnType<typeof stats>;
      lifetimeMaxFootprintBytes: ReturnType<typeof stats>;
      packageIdleWakeups: ReturnType<typeof stats>;
      interruptWakeups: ReturnType<typeof stats>;
    }
  >;
  const baselineSpread =
    Math.max(...summary.baseline.roundP50) /
      Math.min(...summary.baseline.roundP50) -
    1;
  const stable = baselineSpread <= protocol.noiseFraction;
  const checks = {
    p50:
      summary.candidate.wallMs.p50 <=
      summary.baseline.wallMs.p50 * (1 + protocol.noiseFraction),
    roundP50: summary.candidate.roundP50.every(
      (value, round) =>
        value <=
        summary.baseline.roundP50[round] * (1 + protocol.noiseFraction),
    ),
    textBytes:
      summary.candidate.textBytes.max <= summary.baseline.textBytes.max,
    nonImageReplyBytes:
      summary.candidate.nonImageReplyBytes.max <=
      summary.baseline.nonImageReplyBytes.max,
  };
  return {
    outcome: !stable
      ? ("blocked" as const)
      : Object.values(checks).every(Boolean)
        ? ("passed" as const)
        : ("failed" as const),
    stable,
    baselineSpread,
    noiseFraction: protocol.noiseFraction,
    checks,
    summary,
  };
}
