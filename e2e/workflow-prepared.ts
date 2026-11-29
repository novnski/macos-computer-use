// Failure scenarios are recorded before implementation in consolidation-plan.md.
// Exercise the real workflow CLI with a disposable Git project, real TypeScript/Swift
// compilation and controlled version probes. Nested VM operations are forbidden.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("workflow-prepared is guest-only");

const project = resolve(import.meta.dir, "..");
const artifact = resolve(project, "artifacts/workflow-prepared");
await mkdir(artifact, { recursive: true });
const root = await realpath(await mkdtemp(resolve(tmpdir(), "mcu-prepared-")));
const bin = resolve(root, "bin");
const evidence: unknown[] = [];
async function executable(path: string, contents: string) {
  await writeFile(path, contents);
  await chmod(path, 0o755);
}
async function command(args: string[]) {
  const child = Bun.spawn(args, {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${bin}:${root}/node_modules/.bin:${process.env.PATH}`,
      MCU_WORKFLOW_TEST_ROOT: root,
      MCU_VM_LEASE: "",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 120_000,
  });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, output: out + err, stdout: out };
}
async function cli(args: string[], expected?: RegExp) {
  const result = await command([
    process.execPath,
    resolve(project, "scripts/vm.ts"),
    ...args,
  ]);
  evidence.push({ args, ...result });
  assert.equal(result.exit === 0, !expected, result.output);
  if (expected) assert.match(result.output, expected);
  return result.stdout;
}
const counters = () => readFile(resolve(root, "checks.jsonl"), "utf8");
let failure: string | undefined;
try {
  for (const path of [bin, "node_modules/.bin", "eval"])
    await mkdir(resolve(root, path), { recursive: true });
  await executable(
    resolve(bin, "tart"),
    `#!/bin/sh\nif [ "$1" != list ]; then echo forbidden-vm-operation >&2; exit 99; fi\nprintf '[{"Name":"mcu-macos-27","State":"stopped"}]\\n'\n`,
  );
  for (const name of ["rustc", "cargo"])
    await executable(
      resolve(bin, name),
      `#!/bin/sh\necho fixture-${name}-v1\n`,
    );
  const compiler = resolve(
    project,
    "node_modules",
    `@typescript/typescript-darwin-${process.arch}`,
    "lib",
  );
  await cp(compiler, resolve(root, "node_modules/native-typescript/lib"), {
    recursive: true,
  });
  await symlink(
    "../native-typescript/lib/tsc",
    resolve(root, "node_modules/.bin/tsc"),
  );
  await writeFile(resolve(root, "node_modules/input.txt"), "dependency-v1");
  await symlink("missing-tool", resolve(root, "node_modules/stale-tool"));
  await writeFile(
    resolve(root, "eval/probe.ts"),
    "const ready: boolean = true;\n",
  );
  await writeFile(
    resolve(root, "eval/tsconfig.json"),
    JSON.stringify({
      compilerOptions: { noEmit: true, types: [] },
      files: ["probe.ts"],
    }),
  );
  await writeFile(
    resolve(root, "fixture.swift"),
    'print("prepared fixture")\n',
  );
  await writeFile(
    resolve(root, "package.json"),
    JSON.stringify({
      name: "prepared-workflow-fixture",
      scripts: {
        check: "bun fixture.mjs check",
        "check:source": "bun fixture.mjs check",
        "check:catalog": "bun fixture.mjs catalog-check",
        "check:rust": "bun fixture.mjs rust-check",
        build: "bun fixture.mjs build",
      },
    }),
  );
  await writeFile(
    resolve(root, "fixture.mjs"),
    `import { appendFile, mkdir, writeFile } from "node:fs/promises";
import {createHash} from "node:crypto";
const action = process.argv[2];
await appendFile("checks.jsonl", action + "\\n");
if (action === "build") {
  await mkdir("build/macOS Computer Use Worker.app/Contents/Resources", {recursive:true});
  await mkdir("dist", {recursive:true});
  const compiled = Bun.spawnSync(["xcrun", "swiftc", "fixture.swift", "-o", "build/macOS Computer Use Worker.app/fixture"]);
  if (compiled.exitCode) throw new Error(compiled.stderr.toString());
  await writeFile("build/macOS Computer Use Worker.app/Contents/Resources/rust-build-manifest.json", JSON.stringify({fixture:true}));
  await writeFile("build/e2e-support-manifest.json", JSON.stringify({version:1,runtime:"rust",products:[{path:"dist/prepared-fixture-runtime",sha256:createHash("sha256").update("original-output").digest("hex")} ]}));
  await writeFile("dist/prepared-fixture-runtime", "original-output");
}
`,
  );
  await writeFile(
    resolve(root, ".gitignore"),
    "node_modules/\nbuild/\ndist/\nchecks.jsonl\n*.receipt.json\n",
  );
  for (const args of [
    ["git", "init", "-b", "main"],
    ["git", "add", "."],
    [
      "git",
      "-c",
      "user.name=MCU E2E",
      "-c",
      "user.email=mcu@example.invalid",
      "commit",
      "-m",
      "fixture",
    ],
  ]) {
    const result = await command(args);
    assert.equal(result.exit, 0, result.output);
  }
  const output = await cli(["prepare"]);
  const resultPath = output.trim().split("\n").at(-1) as string;
  const result = JSON.parse(await readFile(resultPath, "utf8"));
  assert.equal(result.action, "prepare");
  assert.equal(result.outcome, "passed");
  assert.equal(result.coverage, "not-applicable");
  assert.deepEqual(
    result.steps.map((s: { name: string }) => s.name),
    ["check", "rust-check", "eval-check", "build", "catalog-check"],
  );
  const receipt = result.preparation as string;
  const before = await counters();
  await cli(["prepare", "--prepared", receipt]);
  assert.equal(await counters(), before, "reuse reran preparation");
  const plan = JSON.parse(
    await cli([
      "verify",
      "--prepared",
      receipt,
      "--suite",
      "rust-saved-workflows",
      "--plan",
    ]),
  );
  assert.equal(plan.preparedReceipt, receipt);
  assert(plan.suites.includes("rust-saved-workflows"));
  assert.equal(plan.coverage, "selected");

  await writeFile(
    resolve(root, "untracked.ts"),
    "export const changed = true;\n",
  );
  await cli(["prepare", "--prepared", receipt], /Source changed/);
  await rm(resolve(root, "untracked.ts"));
  await writeFile(resolve(root, "node_modules/input.txt"), "dependency-v2");
  await cli(["prepare", "--prepared", receipt], /Dependencies changed/);
  await writeFile(resolve(root, "node_modules/input.txt"), "dependency-v1");
  await writeFile(
    resolve(root, "dist/prepared-fixture-runtime"),
    "changed-output",
  );
  await cli(["prepare", "--prepared", receipt], /Build outputs changed/);
  await writeFile(
    resolve(root, "dist/prepared-fixture-runtime"),
    "original-output",
  );
  const productPath = resolve(root, "dist/prepared-fixture-runtime");
  const originalMode = (await stat(productPath)).mode & 0o777;
  await chmod(productPath, 0o755);
  await cli(["prepare", "--prepared", receipt], /Build outputs changed/);
  await chmod(productPath, originalMode);
  await symlink("input.txt", resolve(root, "node_modules/alias"));
  await cli(["prepare", "--prepared", receipt], /Dependencies changed/);
  await rm(resolve(root, "node_modules/alias"));

  const original = JSON.parse(await readFile(receipt, "utf8"));
  const edited = resolve(root, "edited.receipt.json");
  await writeFile(
    edited,
    JSON.stringify({ ...original, checkout: "/unrelated" }),
  );
  await cli(["prepare", "--prepared", edited], /another checkout/);
  await writeFile(edited, JSON.stringify({ ...original, version: 1 }));
  await cli(["prepare", "--prepared", edited], /invalid/);
  await writeFile(
    edited,
    JSON.stringify({
      ...original,
      checks: original.checks.filter(
        (step: { name: string }) => step.name !== "catalog-check",
      ),
    }),
  );
  await cli(["prepare", "--prepared", edited], /invalid/);
  await writeFile(edited, JSON.stringify({ ...original, checks: [] }));
  await cli(["prepare", "--prepared", edited], /invalid/);
  await writeFile(
    edited,
    JSON.stringify({ ...original, toolsDigest: "changed" }),
  );
  await cli(
    ["prepare", "--prepared", edited],
    /Toolchain\/configuration changed/,
  );
  await cli(["prepare", "--prepared"], /requires one/);
  await cli(
    ["verify", "--prepared", receipt, "--prepared", receipt, "--plan"],
    /requires one/,
  );
  await cli(["prepare", "--prepared", receipt]);
  assert.equal(await counters(), before, "a refusal rebuilt or reran checks");
} catch (error) {
  failure = String(error);
  throw error;
} finally {
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify({ ok: !failure, failure, evidence }, null, 2),
  );
  await rm(root, { recursive: true, force: true });
}
