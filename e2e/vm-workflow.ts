// CLI/subprocess E2E: forbidden targets and retired clone entry points must fail before tools run.
// Failure inventory: duplicate names; fallback UTM provisioning; silent host refresh; missing help.
// The host workflow is additionally exercised twice against the real native fixture (see guide).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { acquireVmLease } from "../scripts/vm-policy.js";

if (process.env.MACOS_COMPUTER_USE_E2E_VM !== "1")
  throw new Error("VM workflow E2E is guest-only");
const root = resolve(import.meta.dir, "..");
const results: { args: string[]; exit: number; output: string }[] = [];
async function cli(
  args: string[],
  expected: RegExp,
  succeeds = false,
  env: Record<string, string> = {},
) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10000,
    env: { ...process.env, MCU_VM_LEASE: "", ...env },
  });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = `${out}${err}`;
  assert.equal(exit === 0, succeeds, output);
  assert.match(output, expected);
  results.push({ args, exit, output });
}
await cli(["scripts/vm.ts", "help"], /No routine command creates/, true);
for (const name of [
  "mcu-macos-14",
  "mcu-macos-15",
  "mcu-macos-26",
  "mcu-macos-27b",
  "mcu-macos-27-granted",
  "mcu-osworld2",
  "mcu-macarena",
  "99",
])
  await cli(["scripts/vm-e2e.ts", "run", name, "native"], /Unmanaged VM/);
await cli(
  ["eval/runner.ts", "prepare-base", "--approved-vm"],
  /cloning is retired/,
);
await cli(
  ["eval/runner.ts", "run", "--approved"],
  /VM-per-episode runs are forbidden/,
);
await cli(["scripts/vm.ts", "bench", "15"], /Unmanaged VM/);
await cli(["scripts/vm-rescue.ts", "repair", "mcu-osworld2"], /Unmanaged VM/);
await cli(
  ["eval/runner.ts", "mock"],
  /Mock evaluation runs only inside a VM/,
  false,
  { MACOS_COMPUTER_USE_E2E_VM: "" },
);
acquireVmLease("guest E2E concurrency owner");
await cli(["scripts/vm.ts", "check"], /VM workflow is owned by/);
await cli(["scripts/vm.ts", "recover"], /Owner PID .* is alive/);

const artifacts = Bun.spawnSync(
  [resolve(root, "dist/mcu-dev"), "e2e", "vm-workflow", "--artifacts-only"],
  { cwd: root, stdout: "pipe", stderr: "pipe" },
);
assert.equal(
  artifacts.exitCode,
  0,
  artifacts.stderr.toString() || artifacts.stdout.toString(),
);
const report = JSON.parse(artifacts.stdout.toString());
assert.equal(report.outcome, "passed");
assert.equal(report.checks, 29);
results.push(...report.results);

const dir = resolve(root, "artifacts/vm-workflow");
await mkdir(dir, { recursive: true });
const result = { outcome: "passed", checks: results.length, results };
await writeFile(resolve(dir, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
