// Production build orchestration. The installed product contains the signed Rust runtime.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync } from "node:fs";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  packageFiles,
  rustBuildManifest,
  verifyNativeProducts,
} from "./product-entrypoints.js";
import { vmState } from "./vm-policy.js";
import { sourceIdentity } from "./workflow-plan.js";

const args = process.argv.slice(2);
if (
  args.length !== 0 &&
  !(args.length === 2 && args[0] === "--source-checkout" && args[1])
)
  throw new Error("usage: bun scripts/build.ts [--source-checkout PATH]");
const root = await realpath(resolve(args[1] ?? resolve(import.meta.dir, "..")));
const productBuilder = resolve(root, "scripts/mcu-dev");
const supportBuilder = resolve(root, "scripts/build-e2e-support.ts");
for (const script of [productBuilder, supportBuilder]) {
  if (!existsSync(script))
    throw new Error(`Production build support is missing: ${script}`);
}
const command = (script: string) => [
  ...(script === productBuilder
    ? [productBuilder, "app"]
    : [process.execPath, script]),
  "--source-checkout",
  root,
];
const run = (script: string, output: "inherit" | number = "inherit") =>
  Bun.spawn(command(script), {
    cwd: root,
    stdin: "inherit",
    stdout: output,
    stderr: output,
  }).exited;

const source = ({
  commit,
  branch,
  dirty,
  digest,
}: ReturnType<typeof sourceIdentity>) => ({ commit, branch, dirty, digest });
function readSlices(binary: string) {
  const result = Bun.spawnSync(["/usr/bin/xcrun", "lipo", "-archs", binary], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
  });
  assert.equal(
    result.exitCode,
    0,
    `Cannot read Mach-O slices for ${binary}: ${result.stderr.toString().slice(-400)}`,
  );
  const architectures = result.stdout
    .toString()
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort();
  assert.ok(
    architectures.length > 0 &&
      new Set(architectures).size === architectures.length,
    `Invalid Mach-O slices for ${binary}`,
  );
  return architectures;
}

async function recordProductPhase(requestedDirectory: string) {
  assert.ok(
    (await lstat(requestedDirectory)).isDirectory(),
    "Redirected product phase directory",
  );
  const directory = await realpath(requestedDirectory);
  assert.equal(
    dirname(directory),
    await realpath(resolve(vmState, "sessions")),
    "Product phase must belong to an existing guarded workflow session",
  );
  const before = source(sourceIdentity(root));
  const logName = "build-rust-app.log";
  const log = resolve(directory, logName);
  const receipt = resolve(directory, "build-rust-app-phase.json");
  const output = openSync(log, "wx", 0o600);
  console.log(
    JSON.stringify({ productBuildLog: log, productBuildReceipt: receipt }),
  );
  let exitCode: number | null = null;
  let failure: unknown;
  const started = performance.now();
  let wallMs: number;
  try {
    exitCode = await run(productBuilder, output);
  } catch (error) {
    failure = error;
  } finally {
    wallMs = performance.now() - started;
    closeSync(output);
  }

  let evidenceError: unknown;
  let signed: Record<string, unknown> | undefined;
  let after: ReturnType<typeof source> | undefined;
  try {
    after = source(sourceIdentity(root));
    if (exitCode === 0) {
      assert.deepEqual(
        after,
        before,
        "Source changed during product build phase",
      );
      const app = resolve(root, "build/macOS Computer Use Worker.app");
      const manifest = rustBuildManifest(app) as ReturnType<
        typeof rustBuildManifest
      > & { source?: { commit: string; dirty: boolean } };
      verifyNativeProducts(manifest);
      assert.equal(manifest.source?.commit, before.commit);
      assert.equal(manifest.source?.dirty, before.dirty);
      const files = packageFiles(app);
      const main = files.find((file) => file.role === "main-executable");
      const buildManifest = files.find(
        (file) => file.role === "build-manifest",
      );
      assert.ok(
        main && buildManifest,
        "Signed output omitted product or manifest identity",
      );
      const macho = files
        .filter(
          (file) =>
            file.path.startsWith("Contents/MacOS/") ||
            file.role === "scripts-helper",
        )
        .map((file) => ({
          path: file.path,
          sha256: file.sha256,
          architectures: readSlices(resolve(app, file.path)),
        }));
      const architectures = macho.find(
        (file) => file.path === main.path,
      )?.architectures;
      assert.ok(
        architectures &&
          macho.some((file) => file.path.startsWith("Contents/Helpers/")),
        "Missing shipped Mach-O evidence",
      );
      for (const file of macho)
        assert.deepEqual(
          file.architectures,
          architectures,
          `Inconsistent shipped slices: ${file.path}`,
        );
      signed = {
        app,
        buildId: manifest.buildId,
        candidateMainSha256: main.sha256,
        candidateManifestSha256: buildManifest.sha256,
        architectures,
        macho,
        files,
      };
    }
  } catch (error) {
    evidenceError = error;
  }
  try {
    const logHasher = createHash("sha256");
    let logBytes = 0;
    for await (const chunk of Bun.file(log).stream()) {
      logHasher.update(chunk);
      logBytes += chunk.length;
    }
    const raw = `${JSON.stringify(
      {
        version: 1,
        scope: "full_app_build_and_sign",
        profile: "release",
        command: command(productBuilder),
        cwd: root,
        wallMs,
        exitCode,
        source: before,
        sourceAfter: after,
        sourceState: before.dirty ? "dirty" : "clean_committed",
        log: {
          path: logName,
          bytes: logBytes,
          sha256: logHasher.digest("hex"),
        },
        ...(signed ?? {}),
        ...(failure ? { spawnFailure: String(failure) } : {}),
        ...(evidenceError ? { evidenceError: String(evidenceError) } : {}),
      },
      null,
      2,
    )}\n`;
    await writeFile(receipt, raw, { flag: "wx", mode: 0o600 });
    console.log(
      JSON.stringify({
        productBuildReceipt: receipt,
        phaseSha256: createHash("sha256").update(raw).digest("hex"),
        exitCode,
        wallMs,
      }),
    );
  } catch (error) {
    console.error(`Product build phase receipt failed: ${String(error)}`);
    if (exitCode !== null && exitCode !== 0) return exitCode;
    throw error;
  }
  if (failure) throw failure;
  if (exitCode !== 0) return exitCode ?? 1;
  if (evidenceError) throw evidenceError;
  return 0;
}

const sessionDirectory = process.env.MCU_PRODUCT_BUILD_PHASE_DIRECTORY;
const productExit = sessionDirectory
  ? await recordProductPhase(sessionDirectory)
  : await run(productBuilder);
if (productExit !== 0) process.exit(productExit);
const supportExit = await run(supportBuilder);
if (supportExit !== 0) process.exit(supportExit);
