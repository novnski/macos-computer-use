// VM-only rejection E2E: drive the real comparison CLI using staged real product files.
// Every case must stop in provenance, before any helper compilation, fixture or capture.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  copyFile,
  link,
  mkdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  atomicJson,
  digest,
  type Plan,
  products,
  roles,
} from "./rust-capture-perf-protocol.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM only; use vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  "artifacts",
  `rust-capture-perf-contract-${randomUUID()}`,
);
const privateDirectory = resolve(artifact, "private");
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
const planPath = resolve(root, "build/rust-capture-perf/plan.json");
const originalBytes = await readFile(planPath);
const original = JSON.parse(originalBytes.toString("utf8")) as Plan;
const evidence: { name: string; artifact: string }[] = [];
let failure: unknown;
const cases: {
  name: string;
  expected: RegExp;
  mutate: (plan: Plan) => void;
  claimed?: boolean;
}[] = [
  {
    name: "legacy manifest lacks build observations",
    expected: /missing pre\/post build source provenance/,
    mutate: (plan) => {
      delete (
        plan.builds.baseline.manifest as Partial<
          Plan["builds"]["baseline"]["manifest"]
        >
      ).sourceProvenance;
    },
  },
  {
    name: "HEAD changed during build",
    expected: /source changed during build/,
    mutate: (plan) => {
      plan.builds.baseline.manifest.sourceProvenance.after.commit = "0".repeat(
        40,
      );
    },
  },
  {
    name: "tree changed during build",
    expected: /source changed during build/,
    mutate: (plan) => {
      plan.builds.baseline.manifest.sourceProvenance.after.tree = "0".repeat(
        40,
      );
    },
  },
  {
    name: "dirty compilation cannot claim clean source",
    expected: /build source was dirty before compilation/,
    mutate: (plan) => {
      plan.builds.baseline.manifest.sourceProvenance.before.dirty = true;
      plan.builds.baseline.manifest.sourceProvenance.after.dirty = true;
    },
  },
  {
    name: "matching build observations must identify the staged source tree",
    expected: /build source tree proof mismatch/,
    mutate: (plan) => {
      const manifest = plan.builds.baseline.manifest;
      manifest.sourceTree = "0".repeat(40);
      manifest.sourceProvenance.before.tree = manifest.sourceTree;
      manifest.sourceProvenance.after.tree = manifest.sourceTree;
    },
  },
  {
    name: "another guest or boot cannot use the plan",
    expected: /staging plan targets another VM boot/,
    mutate: (plan) => {
      plan.target.bootSessionUuid = "00000000-0000-0000-0000-000000000000";
    },
  },
  {
    name: "the same guest boot cannot reuse a consumed plan",
    expected: /EEXIST/,
    mutate: () => {},
    claimed: true,
  },
];
async function sourceRootRejections() {
  const outer = resolve(privateDirectory, "wrong-source-repository");
  const nested = resolve(outer, "copied-source");
  const alias = resolve(privateDirectory, "aliased-copy");
  await mkdir(resolve(nested, "dist"), { recursive: true });
  await mkdir(resolve(outer, "dist"));
  await writeFile(resolve(outer, ".gitignore"), "copied-source/\ndist/\n");
  await writeFile(
    resolve(outer, "README.md"),
    "Disposable wrong-root E2E repository.\n",
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: outer, stdio: "pipe" });
  git("init", "--quiet");
  git("add", ".gitignore", "README.md");
  git(
    "-c",
    "user.name=Capture Contract Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--quiet",
    "-m",
    "Wrong-root fixture",
  );
  assert.equal(git("status", "--porcelain").toString().trim(), "");
  await symlink(nested, alias, "dir");
  for (const [name, selected, physical, expected] of [
    [
      "nested copy cannot inherit clean outer provenance",
      nested,
      nested,
      /build source must be the Git worktree top level/,
    ],
    [
      "symlink to nested copy cannot inherit clean outer provenance",
      alias,
      nested,
      /build source must be the Git worktree top level/,
    ],
    [
      "incomplete top-level repository refuses before output mutation",
      outer,
      outer,
      /invalid build project layout/,
    ],
  ] as const) {
    const manifestPath = resolve(physical, "dist/rust-build-manifest.json");
    const original = Buffer.from('{"sentinel":"preserve-existing-manifest"}\n');
    await writeFile(manifestPath, original);
    const child = spawnSync(
      process.execPath,
      [resolve(root, "scripts/build.ts"), "--source-checkout", selected],
      {
        cwd: root,
        env: process.env,
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
      },
    );
    const log = resolve(privateDirectory, `source-root-${evidence.length}.log`);
    await writeFile(
      log,
      `${child.stdout ?? ""}${child.stderr ?? ""}${child.error ?? ""}`,
    );
    assert.equal(child.error, undefined, name);
    assert.notEqual(child.status, 0, name);
    assert.match(`${child.stdout}${child.stderr}`, expected, name);
    assert.deepEqual(
      await readFile(manifestPath),
      original,
      `${name}: existing manifest was changed`,
    );
    assert.equal(
      existsSync(resolve(physical, "build")),
      false,
      `${name}: build output was created`,
    );
    evidence.push({ name, artifact: log });
  }
}
try {
  await sourceRootRejections();
  for (const scenario of cases) {
    const plan = structuredClone(original);
    plan.runId = randomUUID();
    plan.createdAt = new Date().toISOString();
    for (const role of roles) {
      const directory = resolve(
        root,
        "build/rust-capture-perf",
        plan.runId,
        role,
        "dist",
      );
      await mkdir(directory, { recursive: true });
      const source = resolve(
        root,
        "build/rust-capture-perf",
        original.runId,
        role,
        "dist",
      );
      for (const product of products)
        await link(resolve(source, product), resolve(directory, product));
      await copyFile(
        resolve(source, "rust-build-manifest.json"),
        resolve(directory, "rust-build-manifest.json"),
      );
    }
    scenario.mutate(plan);
    const manifestPath = resolve(
      root,
      "build/rust-capture-perf",
      plan.runId,
      "baseline/dist/rust-build-manifest.json",
    );
    await atomicJson(manifestPath, plan.builds.baseline.manifest);
    plan.builds.baseline.manifestDigest = await digest(manifestPath);
    if (scenario.claimed) {
      const claims = resolve(
        homedir(),
        "Library/Caches/macos-computer-use/capture-perf-consumed",
      );
      await mkdir(claims, { recursive: true, mode: 0o700 });
      await writeFile(
        resolve(claims, `${plan.runId}.json`),
        JSON.stringify({ suite: "rust-capture-perf-contract" }),
        { flag: "wx", mode: 0o600 },
      );
    }
    await atomicJson(planPath, plan);
    const child = spawnSync(
      process.execPath,
      [resolve(root, "e2e/rust-capture-perf.ts")],
      {
        cwd: root,
        env: process.env,
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      },
    );
    await writeFile(
      resolve(privateDirectory, `${plan.runId}.log`),
      `${child.stdout ?? ""}${child.stderr ?? ""}${child.error ?? ""}`,
    );
    assert.equal(
      child.error,
      undefined,
      `${scenario.name}: child did not finish`,
    );
    assert.equal(child.status, 1, scenario.name);
    const line = child.stdout.trim().split("\n").at(-1);
    assert.ok(line, scenario.name);
    const summary = JSON.parse(line) as {
      outcome: string;
      artifact: string;
      errors: string[];
    };
    assert.equal(summary.outcome, "blocked", scenario.name);
    assert.match(summary.errors.join("\n"), scenario.expected, scenario.name);
    const result = JSON.parse(
      await readFile(resolve(summary.artifact, "result.json"), "utf8"),
    );
    assert.deepEqual(result.samples, [], scenario.name);
    assert.equal(result.fixture, undefined, scenario.name);
    assert.equal(
      existsSync(resolve(summary.artifact, "private/process-probe")),
      false,
      scenario.name,
    );
    evidence.push({ name: scenario.name, artifact: summary.artifact });
  }
} catch (error) {
  failure = error;
} finally {
  // Restore the original bytes even when a rejection regresses. Its one-use claim is untouched.
  const restored = `${planPath}.${process.pid}.restore`;
  await writeFile(restored, originalBytes, { flag: "wx" });
  await rename(restored, planPath);
}
const outcome = failure === undefined ? "passed" : "failed";
await atomicJson(resolve(artifact, "result.json"), {
  suite: "rust-capture-perf-contract",
  outcome,
  evidence,
  error: failure === undefined ? undefined : String(failure),
});
console.log(
  JSON.stringify({
    suite: "rust-capture-perf-contract",
    outcome,
    scenarios: evidence.length,
    artifact,
  }),
);
if (failure !== undefined) throw failure;
