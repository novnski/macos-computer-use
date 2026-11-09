// Explicit offline reconstruction. This never installs or launches the application or a VM.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import {
  fileDigest,
  frozenInventory,
  sha256,
  verifyFrozenBaseline,
} from "./frozen-legacy-baseline.js";

const sourceCommit = "c7bb87d2ddc83566b4f98755865ab03b86f6a66c";
const root = await realpath(resolve(import.meta.dir, ".."));
const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  const value = args[index + 1];
  assert.ok(
    index >= 0 && value && !value.startsWith("--"),
    `${name} is required`,
  );
  assert.equal(args.lastIndexOf(name), index);
  assert.ok(isAbsolute(value), `${name} must be absolute`);
  return resolve(value);
};
assert.equal(args.length, 6, "Use --worktree ABS --output ABS --evidence ABS");
assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64", "Only an arm64 baseline is in scope");
const [worktree, output, evidence] = await Promise.all(
  [option("--worktree"), option("--output"), option("--evidence")].map(
    async (path) => resolve(await realpath(dirname(path)), basename(path)),
  ),
);
const paths = [root, worktree, output, evidence];
for (let i = 0; i < paths.length; i++)
  for (let j = i + 1; j < paths.length; j++) {
    const rel = relative(paths[i], paths[j]);
    const reverse = relative(paths[j], paths[i]);
    assert.ok(
      rel &&
        (rel.startsWith("../") || isAbsolute(rel)) &&
        (reverse.startsWith("../") || isAbsolute(reverse)),
      "Inputs/output/evidence must be disjoint",
    );
  }
for (const path of [worktree, output, evidence])
  assert.equal(existsSync(path), false, `Refusing existing path: ${path}`);
const run = promisify(execFile);
const git = async (...command: string[]) =>
  (await run("git", ["-C", root, ...command], { maxBuffer: 16 * 1024 * 1024 }))
    .stdout;
assert.equal((await git("rev-parse", sourceCommit)).trim(), sourceCommit);
await mkdir(evidence, { recursive: false, mode: 0o700 });
const sourceTree = (await git("rev-parse", `${sourceCommit}^{tree}`)).trim();
const archive = resolve(evidence, "source.tar");
await git("archive", "--format=tar", "--output", archive, sourceCommit);
await git("worktree", "add", "--detach", worktree, sourceCommit);
const original = await readFile(resolve(worktree, "scripts/build.ts"), "utf8");
const start = original.indexOf("// Rust migration candidates.");
const end = original.indexOf("const extension = await Bun.build", start);
assert.ok(start > 0 && end > start, "Historical builder boundary changed");
const derived = original.slice(0, start) + original.slice(end);
await writeFile(resolve(evidence, "original-build.ts"), original);
await writeFile(resolve(evidence, "rebuild.ts"), derived);
await cp(
  resolve(worktree, "scripts/swift-compiler-cache.ts"),
  resolve(evidence, "swift-compiler-cache.ts"),
);
const adaptation = await run("git", [
  "diff",
  "--no-index",
  "--no-color",
  "--",
  resolve(evidence, "original-build.ts"),
  resolve(evidence, "rebuild.ts"),
]).catch((error: Error & { code?: number; stdout?: string }) => {
  if (error.code !== 1 || !error.stdout) throw error;
  return { stdout: error.stdout };
});
await writeFile(resolve(evidence, "builder.patch"), adaptation.stdout);

await writeFile(
  resolve(evidence, "builder-adaptation.json"),
  JSON.stringify(
    {
      reason:
        "Omit unused Rust migration candidate compilation while retaining every legacy Swift/TypeScript/extension build step",
      originalSha256: sha256(original),
      derivedSha256: sha256(derived),
      removedSha256: sha256(original.slice(start, end)),
      removedStart: start,
      removedEnd: end,
    },
    null,
    2,
  ),
);
const env = { ...process.env, MACOS_COMPUTER_USE_UNIVERSAL: "0" };
async function logged(name: string, command: string, commandArgs: string[]) {
  const stdoutPath = resolve(evidence, `${name}.stdout.log`);
  const stderrPath = resolve(evidence, `${name}.stderr.log`);
  const stdout = await import("node:fs").then(({ openSync }) =>
    openSync(stdoutPath, "wx", 0o600),
  );
  const stderr = await import("node:fs").then(({ openSync }) =>
    openSync(stderrPath, "wx", 0o600),
  );
  const started = Date.now();
  const child = spawn(command, commandArgs, {
    cwd: worktree,
    env,
    stdio: ["ignore", stdout, stderr],
  });
  const result = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((done, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => done({ code, signal }));
  }).finally(async () => {
    const { closeSync } = await import("node:fs");
    closeSync(stdout);
    closeSync(stderr);
  });
  await writeFile(
    resolve(evidence, `${name}.json`),
    JSON.stringify({
      command: [command, ...commandArgs],
      cwd: worktree,
      wallMs: Date.now() - started,
      ...result,
    }),
  );
  assert.equal(result.code, 0, `${name} failed; inspect ${stderrPath}`);
}
async function verifySource() {
  assert.equal(
    (await run("git", ["-C", worktree, "rev-parse", "HEAD"])).stdout.trim(),
    sourceCommit,
    "Historical source revision changed",
  );
  assert.equal(
    (
      await run("git", [
        "-C",
        worktree,
        "status",
        "--porcelain",
        "--untracked-files=no",
      ])
    ).stdout,
    "",
    "Historical tracked source changed",
  );
}
try {
  await verifySource();
  await logged("dependencies", process.execPath, [
    "install",
    "--frozen-lockfile",
  ]);
  await logged("legacy-build", process.execPath, [
    resolve(evidence, "rebuild.ts"),
    "--source-checkout",
    worktree,
  ]);
  await verifySource();
  const version = async (command: string, argv: string[]) => {
    const result = await run(command, argv);
    return `${result.stdout}${result.stderr}`.trim();
  };
  const sdk = await version("xcrun", ["--show-sdk-path"]);
  const app = resolve(worktree, "build/macOS Computer Use Worker.app");
  const receipt = {
    kind: "rebuilt-legacy-baseline",
    sourceCommit,
    sourceTree,
    architecture: "arm64",
    originalBytesRecovered: false,
    createdAt: new Date().toISOString(),
    sourceArchive: await fileDigest(archive),
    originalBuilder: { sha256: sha256(original) },
    derivedBuilder: {
      sha256: sha256(derived),
      adaptation: await fileDigest(
        resolve(evidence, "builder-adaptation.json"),
      ),
    },
    toolchain: {
      bun: Bun.version,
      swift: await version("xcrun", ["swiftc", "--version"]),
      sdk,
      sdkSettings: await fileDigest(resolve(sdk, "SDKSettings.json")),
      xcode: await version("xcode-select", ["-p"]),
    },
    signing: await version("codesign", ["-d", "-r-", "--verbose=4", app]),
    buildEvidence: {
      dependencies: await fileDigest(resolve(evidence, "dependencies.json")),
      dependencyStdout: await fileDigest(
        resolve(evidence, "dependencies.stdout.log"),
      ),
      dependencyStderr: await fileDigest(
        resolve(evidence, "dependencies.stderr.log"),
      ),
      build: await fileDigest(resolve(evidence, "legacy-build.json")),
      buildStdout: await fileDigest(
        resolve(evidence, "legacy-build.stdout.log"),
      ),
      buildStderr: await fileDigest(
        resolve(evidence, "legacy-build.stderr.log"),
      ),
      adaptationPatch: await fileDigest(resolve(evidence, "builder.patch")),
      compilerCacheHelper: await fileDigest(
        resolve(evidence, "swift-compiler-cache.ts"),
      ),
    },
    locks: {
      bun: await fileDigest(resolve(worktree, "bun.lock")),
      package: await fileDigest(resolve(worktree, "package.json")),
    },
  };
  const receiptPath = resolve(evidence, "reconstruction.json");
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: "wx",
  });
  await mkdir(output, { recursive: false, mode: 0o700 });
  await mkdir(resolve(output, "build"));
  for (const path of [
    "build/macOS Computer Use Worker.app",
    "dist",
    "node_modules",
    "skills",
    "package.json",
    "bun.lock",
  ]) {
    await cp(resolve(worktree, path), resolve(output, path), {
      recursive: true,
      preserveTimestamps: true,
      dereference: false,
      verbatimSymlinks: true,
    });
  }
  const files = await frozenInventory(output);
  const manifest = {
    kind: "frozen-pre-cutover-baseline",
    rebuilt: true,
    originalBytesRecovered: false,
    architecture: "arm64",
    sourceCommit,
    sourceTree,
    sourceArchiveSha256: receipt.sourceArchive.sha256,
    reconstructionReceiptSha256: (await fileDigest(receiptPath)).sha256,
    inventorySha256: sha256(JSON.stringify(files)),
    files,
  };
  await writeFile(
    resolve(output, "baseline-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { flag: "wx" },
  );
  const verified = await verifyFrozenBaseline(output);
  const runtimeArchive = resolve(evidence, "runtime.tar.gz");
  await run("tar", ["-czf", runtimeArchive, "-C", output, "."], {
    timeout: 600000,
  });
  await verifyFrozenBaseline(output);
  await writeFile(
    resolve(evidence, "result.json"),
    JSON.stringify(
      {
        outcome: "passed",
        output,
        worktree,
        sourceCommit,
        originalBytesRecovered: false,
        manifest: verified.manifestDigest,
        main: verified.main,
        inventorySha256: verified.inventorySha256,
        runtimeArchive: await fileDigest(runtimeArchive),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      outcome: "passed",
      output,
      evidence,
      manifestSha256: verified.manifestDigest.sha256,
    }),
  );
} catch (error) {
  await writeFile(
    resolve(evidence, "failure.json"),
    JSON.stringify({
      outcome: "failed",
      error: String(error),
      worktree,
      output,
    }),
  );
  throw error;
}
