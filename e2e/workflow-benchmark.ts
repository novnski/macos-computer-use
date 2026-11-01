// Failure inventory: consolidation-plan.md. Exercise public CLI planning and the actual
// sequential orchestrator against disposable runner subprocesses; no model or nested VM.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  benchmarkPlan,
  runBenchmarkBatch,
} from "../scripts/workflow-benchmark.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("workflow-benchmark is guest-only");
const project = resolve(import.meta.dir, "..");
const artifact = resolve(project, "artifacts/workflow-benchmark");
await mkdir(artifact, { recursive: true });
const root = await mkdtemp(resolve(tmpdir(), "mcu-benchmark-batch-"));
const evidence: unknown[] = [];
let failure: string | undefined;
async function command(args: string[]) {
  const child = Bun.spawn(args, {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit, output: out + err };
}
const selection = [
  "--suite",
  "macarena",
  "--suite",
  "osworld-port",
  "--max-usd",
  "5",
  "--approved",
];
try {
  const planned = await command([
    process.execPath,
    resolve(project, "scripts/vm.ts"),
    "bench",
    "15",
    ...selection,
    "--plan",
  ]);
  assert.equal(planned.exit, 0, planned.output);
  assert.deepEqual(JSON.parse(planned.output).families, [
    "macarena",
    "osworld-port",
  ]);
  evidence.push({ scenario: "public-plan", ...planned });
  for (const args of [
    ["--suite", "unknown", "--max-usd", "5", "--approved"],
    ["--suite", "macarena", "--max-usd", "NaN", "--approved"],
    ["--suite", "macarena", "--max-usd", "5"],
    [...selection, "--resume", "/tmp/old-run"],
    [...selection, "--max-usd", "10"],
  ]) {
    const rejected = await command([
      process.execPath,
      resolve(project, "scripts/vm.ts"),
      "bench",
      "15",
      ...args,
      "--plan",
    ]);
    assert.notEqual(rejected.exit, 0, rejected.output);
    evidence.push({ scenario: "invalid-plan", args, ...rejected });
  }
  await mkdir(resolve(root, "eval"));
  await writeFile(
    resolve(root, "eval/runner.ts"),
    `
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
const args=process.argv.slice(2), value=(name)=>args[args.indexOf(name)+1];
const policy=JSON.parse(await readFile("policy.json","utf8"));
const family=value("--suite"), maxUsd=Number(value("--max-usd")), out=value("--out");
await appendFile("calls.jsonl",JSON.stringify({family,maxUsd})+"\\n");
await mkdir(out,{recursive:true});
if (policy.mode!=="missing") await writeFile(out+"/run-result.json", JSON.stringify({
  version:policy.mode==="legacy"?1:2,runtime:"rust",spendComplete:policy.mode!=="unresolved",maxUsd,episodes:1,spentUsd:policy.mode==="invalid" ? "unknown" : policy.cost,
  infrastructureFailures:policy.mode==="infrastructure" ? 1 : 0,
  stopped:policy.mode==="stopped" ? "run cost cap" : undefined,
}));
`,
  );
  const step = async (_name: string, args: string[]) => {
    const result = await command(args);
    assert.equal(result.exit, 0, result.output);
  };
  for (const [mode, cost] of [
    ["normal", 1.25],
    ["exhausted", 5],
    ["missing", 1],
    ["invalid", 1],
    ["unresolved", 1],
    ["legacy", 1],
    ["infrastructure", 1],
    ["stopped", 1],
  ] as const) {
    await writeFile(
      resolve(root, "policy.json"),
      JSON.stringify({ mode, cost }),
    );
    await writeFile(resolve(root, "calls.jsonl"), "");
    const directory = resolve(root, mode);
    let error: string | undefined;
    try {
      await runBenchmarkBatch(root, directory, benchmarkPlan(selection), step);
    } catch (caught) {
      error = String(caught);
    }
    const report = JSON.parse(
      await readFile(resolve(directory, "benchmark-batch.json"), "utf8"),
    );
    const calls = (await readFile(resolve(root, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    if (mode === "normal") {
      assert.equal(error, undefined);
      assert.equal(report.complete, true);
      assert.equal(report.spentUsd, 2.5);
      assert.deepEqual(
        calls.map((call) => call.maxUsd),
        [5, 3.75],
      );
    } else {
      assert.equal(report.complete, false);
      assert.equal(
        calls.length,
        1,
        "started another family after uncertainty/exhaustion",
      );
      if (
        [
          "missing",
          "invalid",
          "infrastructure",
          "unresolved",
          "legacy",
        ].includes(mode)
      )
        assert(error);
      if (["missing", "invalid", "unresolved", "legacy"].includes(mode)) {
        assert.equal(report.spentUsd, null);
        assert.equal(report.spendComplete, false);
      }
    }
    evidence.push({ mode, report, calls, error });
  }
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
