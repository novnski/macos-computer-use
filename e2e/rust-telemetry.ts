// VM-only subprocess E2E. Failure contract: docs/features/rust-telemetry.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { appBinary } from "./rust-environment.js";
import { telemetryCorrelation } from "./rust-telemetry-correlation.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "run through vm-e2e");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
  "rust telemetry requires an actual E2E VM",
);

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-telemetry-${Date.now()}`);
const directory = resolve(artifact, "private");
const binary = resolve(root, "build/rust-telemetry-probe");
await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
const sentinel = "private payload: password=https://example.invalid/token";
const baseEnv = {
  ...process.env,
  MACOS_COMPUTER_USE_LOG_STDERR: "0",
  MACOS_COMPUTER_USE_RUN_ID: "rust-telemetry-e2e",
  MACOS_COMPUTER_USE_SUITE: "rust-telemetry",
  MACOS_COMPUTER_USE_TASK_ID: "failure-contract",
  MACOS_COMPUTER_USE_EPISODE_ID: "single",
  MCU_E2E_PRIVATE_PANIC: sentinel,
} as Record<string, string>;
// The offline section, every probe mode on disposable logs below `private` and the diagnostics
// manifest, runs in the native runner (crates/mcu-e2e/src/telemetry.rs). It makes the checks
// this file made before the product chain and leaves their figures in offline-result.json.
// result.json is the suite's result: only the report at the end writes it, after the product
// chain, which stays here unchanged, has passed.
execFileSync(
  resolve(root, "dist/mcu-dev"),
  [
    "e2e",
    "rust-telemetry-offline",
    "--artifact",
    artifact,
    "--source-checkout",
    root,
  ],
  { cwd: root, encoding: "utf8", timeout: 300_000 },
);
const offline = JSON.parse(
  await readFile(resolve(artifact, "offline-result.json"), "utf8"),
) as Record<string, unknown>;
assert.equal(offline.outcome, "passed", "the offline section did not pass");
const correlation = await telemetryCorrelation(root, artifact, baseEnv);
const hashes: Record<string, string> = {};
for (const file of [
  binary,
  appBinary(root),
  ...["mcu-server", "mcu-gateway"].map((name) => resolve(root, "dist", name)),
])
  hashes[file.slice(file.lastIndexOf("/") + 1)] = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      schemaVersion: 2,
      hashes,
      burst: offline.burst,
      shutdownRaces: offline.shutdownRaces,
      crashRecovery: offline.crashRecovery,
      terminalBackpressure: offline.terminalBackpressure,
      pendingShutdown: offline.pendingShutdown,
      drainingOwnerFile: offline.drainingOwnerFile,
      emitP95Micros: offline.emitP95Micros,
      correlation,
      diagnosticPathIndexes: offline.diagnosticPathIndexes,
      privateFiles: await readdir(directory),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust telemetry passed: ${artifact}`);
