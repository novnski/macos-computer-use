// Failure inventory before implementation: mismatched default suite maps; implicit
// benchmarks; missing paired dependencies; unknown changes under-tested; untracked
// sources omitted from provenance; dirty/primary/evidence-bearing worktrees retired;
// stale approval or active compiler accepted; helper cache stale/corrupt/failed compile;
// artifact rescue and per-suite timeout (see e2e/workflow-maintenance-rescue.ts).
// Real CLI, Git worktrees and Swift compiler are exercised only inside the VM.
import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { verifyRescueAndTimeout } from "./workflow-maintenance-rescue.js";

if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
  throw new Error("guest-only");
const project = resolve(import.meta.dir, "..");
const artifact = resolve(project, "artifacts/workflow-maintenance");
await mkdir(artifact, { recursive: true });
const sandbox = await realpath(
  await mkdtemp(resolve(tmpdir(), "mcu-workflow-maintenance-")),
);
const root = resolve(sandbox, "main");
await mkdir(root);
const results: { args: string[]; exit: number; output: string }[] = [];
async function command(
  args: string[],
  cwd = root,
  env: Record<string, string> = {},
) {
  const p = Bun.spawn(args, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [out, err, exit] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { exit, stdout: out, stderr: err, output: out + err };
}
async function git(args: string[]) {
  const r = await command(["git", ...args]);
  assert.equal(r.exit, 0, r.output);
}
const tool = resolve(project, "scripts/vm.ts");
async function cli(
  args: string[],
  expected?: RegExp,
  env: Record<string, string> = {},
) {
  const r = await command([process.execPath, tool, ...args], project, {
    MCU_WORKFLOW_TEST_ROOT: root,
    MCU_VM_LEASE: "",
    ...env,
  });
  assert.equal(r.exit === 0, !expected, `${JSON.stringify(args)}\n${r.output}`);
  if (expected) assert.match(r.output, expected);
  results.push({ args, ...r });
  return r.output;
}
try {
  const nativePlan = await command(
    [
      resolve(project, "dist/mcu-dev"),
      "verify-plan",
      "--evidence",
      resolve(artifact, "native-plan.json"),
    ],
    project,
  );
  assert.equal(nativePlan.exit, 0, nativePlan.output);
  await git(["init", "-b", "main"]);
  await writeFile(resolve(root, ".gitignore"), "artifacts/\ntarget/\n.env\n");
  await writeFile(
    resolve(root, "README.md"),
    "Synthetic workflow repository\n",
  );
  await git(["add", "."]);
  await git([
    "-c",
    "user.name=MCU E2E",
    "-c",
    "user.email=mcu-e2e@example.invalid",
    "commit",
    "-m",
    "fixture",
  ]);
  const initial = JSON.parse(await cli(["verify", "--plan"]));
  assert(initial.suites.includes("native"));
  assert(initial.suites.includes("vm-workflow"));
  assert(!initial.suites.includes("bench"));
  const full = JSON.parse(await cli(["verify", "--all", "--plan"]));
  assert.equal(full.coverage, "full-ordinary");
  assert(initial.suites.every((name: string) => full.suites.includes(name)));
  assert(
    !full.suites.some(
      (s: string) => s === "bench" || s.startsWith("rust-action-perf"),
    ),
  );
  const map = await command(
    [process.execPath, resolve(project, "scripts/vm-e2e-suite-map.ts")],
    project,
  );
  assert.equal(map.exit, 0, map.output);
  assert.deepEqual(
    map.output
      .trim()
      .split("\n")
      .map((s) => s.split("|")[0]),
    full.suites,
  );
  await cli(["verify", "--suite", "unknown", "--plan"], /Unknown suite/);
  await cli(
    ["verify", "--suite", "bench", "--plan"],
    /explicit approval and cost cap/,
  );
  const paired = JSON.parse(
    await cli([
      "verify",
      "--suite",
      "rust-action-perf",
      "--approved",
      "--max-usd",
      "1",
      "--plan",
    ]),
  );
  assert(paired.suites.includes("rust-action-perf-main"));
  await mkdir(resolve(root, "crates/mcu-e2e/src"), { recursive: true });
  await writeFile(
    resolve(root, "crates/mcu-e2e/src/ax_press.rs"),
    "// changed fixture\n",
  );
  const feature = JSON.parse(await cli(["verify", "--plan"]));
  assert(feature.suites.includes("rust-press"));
  assert.notEqual(feature.source.digest, initial.source.digest);
  await mkdir(resolve(root, "native"));
  await writeFile(
    resolve(root, "native/Unknown.swift"),
    "// broad runtime change\n",
  );
  const broad = JSON.parse(await cli(["verify", "--plan"]));
  assert.equal(broad.coverage, "full-ordinary");
  await rm(resolve(root, "native"), { recursive: true });
  await rm(resolve(root, "crates"), { recursive: true });
  const primary = JSON.parse(
    await cli(["maintain", "--plan", "--worktree", root]),
  );
  assert(primary.blockers.some((s: string) => /primary/.test(s)));
  const wt = resolve(sandbox, "feature checkout");
  await git(["worktree", "add", "-b", "feature", wt]);
  await mkdir(resolve(wt, "artifacts"));
  await writeFile(resolve(wt, "artifacts/unique.log"), "unique evidence");
  const pinned = JSON.parse(
    await cli(["maintain", "--plan", "--worktree", wt]),
  );
  assert(pinned.blockers.some((s: string) => /evidence|ignored/.test(s)));
  await cli(
    ["maintain", "--retire", wt, "--approved-sha256", pinned.digest],
    /retirement blocked/,
  );
  assert.equal(
    await readFile(resolve(wt, "artifacts/unique.log"), "utf8"),
    "unique evidence",
  );
  await rm(resolve(wt, "artifacts"), { recursive: true });
  await writeFile(resolve(wt, ".env"), "PLACEHOLDER=not-a-secret\n");
  const secret = JSON.parse(
    await cli(["maintain", "--plan", "--worktree", wt]),
  );
  assert(secret.blockers.length > 0);
  await rm(resolve(wt, ".env"));
  const ready = JSON.parse(await cli(["maintain", "--plan", "--worktree", wt]));
  assert.equal(ready.blockers.length, 0);
  await cli(
    ["maintain", "--retire", wt, "--approved-sha256", "bad"],
    /approval.*changed|plan.*changed/,
  );
  // This is only a nested synthetic Git repository; the stub permits inventory and
  // rejects any attempt to start/manage a VM from this storage/retirement scenario.
  const bin = resolve(sandbox, "bin");
  await mkdir(bin);
  const tart = resolve(bin, "tart");
  await writeFile(
    tart,
    '#!/bin/sh\nif [ "$1" != list ]; then exit 99; fi\nprintf \'[{"Name":"mcu-macos-27","State":"stopped"}]\\n\'\n',
  );
  await chmod(tart, 0o755);
  const buildOwner = Bun.spawn(
    [
      "python3",
      "-u",
      "-c",
      "import fcntl,sys; f=open(sys.argv[1],'a+'); fcntl.flock(f,fcntl.LOCK_EX); print('ready',flush=True); sys.stdin.readline()",
      resolve(root, ".git/mcu-build.lock"),
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  try {
    const reader = buildOwner.stdout.getReader();
    const signal = await reader.read();
    assert.match(new TextDecoder().decode(signal.value), /ready/);
    reader.releaseLock();
    await cli(
      ["maintain", "--retire", wt, "--approved-sha256", ready.digest],
      /Build owner active/,
      { PATH: `${bin}:${process.env.PATH}` },
    );
    assert(await Bun.file(resolve(wt, "README.md")).exists());
  } finally {
    buildOwner.stdin.end();
    await buildOwner.exited;
  }
  await cli(
    ["maintain", "--retire", wt, "--approved-sha256", ready.digest],
    undefined,
    { PATH: `${bin}:${process.env.PATH}` },
  );
  assert.equal(await Bun.file(resolve(wt, "README.md")).exists(), false);
  const helper = resolve(project, "scripts/vm-guest-helper.ts");
  const source = resolve(artifact, "probe.swift");
  const events = resolve(artifact, "helper-cache.jsonl");
  await writeFile(source, 'print("helper-v1")\n');
  async function compile() {
    const r = await command(
      [process.execPath, helper, "probe", source, events],
      project,
    );
    assert.equal(r.exit, 0, r.output);
    return r.stdout.trim();
  }
  const first = await compile();
  assert.match((await command([first], project)).output, /helper-v1/);
  await compile();
  const fixedTime = new Date("2026-01-01");
  await utimes(source, fixedTime, fixedTime);
  await writeFile(source, 'print("helper-v2")\n');
  await utimes(source, fixedTime, fixedTime);
  const changed = await compile();
  assert.match((await command([changed], project)).output, /helper-v2/);
  await writeFile(changed, "corrupt cache");
  await compile();
  assert.match((await command([changed], project)).output, /helper-v2/);
  await writeFile(source, "this is invalid Swift\n");
  const failed = await command(
    [process.execPath, helper, "probe", source, events],
    project,
  );
  assert.notEqual(failed.exit, 0);
  results.push({ args: ["helper-invalid-compile"], ...failed });
  const logs = (await readFile(events, "utf8"))
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  assert.equal(logs.length, 4);
  assert(logs[1].cacheHit);
  assert(!logs[2].cacheHit && !logs[3].cacheHit);
  assert.equal(
    (await readdir(resolve(first, ".."))).filter((n) => n === "helper").length,
    1,
  );
  await verifyRescueAndTimeout(project, sandbox, results);
  const result = {
    outcome: "passed",
    checks: results.length,
    results,
    helperEvents: logs,
  };
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(result, null, 2),
  );
  console.log(
    JSON.stringify({ outcome: "passed", checks: results.length, artifact }),
  );
} catch (error) {
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      { outcome: "failed", results, failure: String(error) },
      null,
      2,
    ),
  );
  throw error;
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
