// Host-side file staging only: no builds, VM operations, app launches or captures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  atomicJson,
  type Build,
  digest,
  type Plan,
  products,
  protocol,
  roles,
  sourceDigests,
  verifyBuild,
} from "../e2e/rust-capture-perf-protocol.js";

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const options = new Map<string, string>();
const allowed = [
  "--baseline-checkout",
  "--expected-baseline-commit",
  "--expected-candidate-commit",
  "--target-vm",
  "--target-boot-session-uuid",
];
for (let i = 0; i < args.length; i += 2) {
  assert.ok(
    allowed.includes(args[i]) &&
      args[i + 1] &&
      !args[i + 1].startsWith("--") &&
      !options.has(args[i]),
    "usage: --baseline-checkout PATH --expected-baseline-commit FULL_SHA --expected-candidate-commit FULL_SHA --target-vm NAME --target-boot-session-uuid UUID",
  );
  options.set(args[i], args[i + 1]);
}
for (const option of allowed)
  assert.ok(options.has(option), `missing ${option}`);
const target = {
  name: options.get("--target-vm") as string,
  bootSessionUuid: (
    options.get("--target-boot-session-uuid") as string
  ).toLowerCase(),
};
assert.match(target.name, /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
assert.match(
  target.bootSessionUuid,
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
);
const git = (checkout: string, ...arguments_: string[]) =>
  execFileSync("git", arguments_, { cwd: checkout, encoding: "utf8" }).trim();
async function build(checkout: string, expected: string): Promise<Build> {
  assert.match(expected, /^[0-9a-f]{40,64}$/);
  const commit = git(checkout, "rev-parse", "HEAD");
  assert.equal(commit, expected, "unexpected checkout HEAD");
  assert.equal(
    git(checkout, "status", "--porcelain", "--untracked-files=normal"),
    "",
    "stage only clean checkouts",
  );
  const manifestPath = resolve(checkout, "dist/rust-build-manifest.json");
  const result: Build = {
    source: {
      commit,
      tree: git(checkout, "rev-parse", "HEAD^{tree}"),
      branch: git(checkout, "rev-parse", "--abbrev-ref", "HEAD"),
    },
    checkout,
    manifest: JSON.parse(await readFile(manifestPath, "utf8")),
    manifestDigest: await digest(manifestPath),
    products: Object.fromEntries(
      await Promise.all(
        products.map(async (name) => [
          name,
          await digest(resolve(checkout, "dist", name)),
        ]),
      ),
    ),
  };
  await verifyBuild(checkout, result, expected);
  return result;
}
const baselineRoot = resolve(options.get("--baseline-checkout") as string);
const baseline = await build(
  baselineRoot,
  options.get("--expected-baseline-commit") as string,
);
const candidate = await build(
  root,
  options.get("--expected-candidate-commit") as string,
);
const producer = await digest(resolve(root, "scripts/build.ts"));
for (const built of [baseline, candidate])
  assert.deepEqual(
    built.manifest.producer,
    producer,
    "rebuild both products with this provenance producer",
  );
assert.notEqual(
  baseline.source.commit,
  candidate.source.commit,
  "baseline and candidate must be distinct commits",
);
assert.notEqual(
  baseline.products["mcu-server"].sha256,
  candidate.products["mcu-server"].sha256,
  "identical capture products are not an RM-025B comparison",
);
const runId = randomUUID();
const plan: Plan = {
  suite: "rust-capture-perf",
  runId,
  createdAt: new Date().toISOString(),
  target,
  protocol,
  harness: {
    commit: candidate.source.commit,
    tree: candidate.source.tree,
    sources: await sourceDigests(root),
  },
  builds: { baseline, candidate },
};
for (const role of roles) {
  const checkout = role === "baseline" ? baselineRoot : root;
  const destination = resolve(root, "build/rust-capture-perf", runId, role);
  await mkdir(resolve(destination, "dist"), { recursive: true });
  for (const name of [...products, "rust-build-manifest.json"])
    await copyFile(
      resolve(checkout, "dist", name),
      resolve(destination, "dist", name),
    );
  await verifyBuild(
    destination,
    plan.builds[role],
    plan.builds[role].source.commit,
  );
  // Catch edits or source movement during staging as well as before it.
  assert.deepEqual(
    await build(checkout, plan.builds[role].source.commit),
    plan.builds[role],
  );
}
assert.deepEqual(await sourceDigests(root), plan.harness.sources);
await atomicJson(resolve(root, "build/rust-capture-perf/plan.json"), plan);
console.log(
  JSON.stringify({
    outcome: "staged_only",
    runId,
    plan: "build/rust-capture-perf/plan.json",
    baseline: baseline.source.commit,
    candidate: candidate.source.commit,
    target,
  }),
);
