// App-owned Rust engine + real AppKit fixture. No legacy controller or Node evaluator.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { eventually, processEnv } from "./rust-action-settle-helpers.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { verifyProductionCatalog } from "./rust-production-catalog.js";
import { verifyProductionWorker } from "./rust-production-worker.js";
import { harness } from "./rust-workflows-harness.js";
import { socketPath } from "./socket-dir.js";

if (
  process.env.MACOS_COMPUTER_USE_E2E_VM !== "1" ||
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim() !== "1"
)
  throw new Error("rust-production is VM-only");
const headed = process.argv.includes("--headed");
const measure = process.argv.includes("--measure-interaction");
const h = await harness({
  suite: measure
    ? "native-interaction-loop"
    : headed
      ? "rust-presentation"
      : "rust-production",
});
const socket = socketPath("production-engine.sock");
const ready = resolve(h.privateDir, "ready");
const stop = resolve(h.privateDir, "stop");
const trace = resolve(h.privateDir, "host.jsonl");
const ownerEnv = privateEngineEnvironment(
  h.root,
  {
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
    MACOS_COMPUTER_USE_ACTIVITY_DIR: resolve(h.privateDir, "activity"),
    MACOS_COMPUTER_USE_MIGRATION_SETTINGS_DOMAIN:
      "dev.novnski.macos-computer-use.worker.e2e",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
    MACOS_COMPUTER_USE_READY_FILE: ready,
    MACOS_COMPUTER_USE_STOP_FILE: stop,
    MACOS_COMPUTER_USE_TRACE_FILE: trace,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  },
  headed ? "app" : "engine-host",
);
const ownerStarted = performance.now();
const host = spawn(appBinary(h.root), headed ? [] : ["--engine-host"], {
  cwd: h.root,
  env: ownerEnv,
  stdio: ["ignore", "ignore", "pipe"],
});
let hostError = "";
host.stderr.on("data", (chunk) => {
  hostError += String(chunk);
});
let failure: unknown;
try {
  await eventually(
    async () => existsSync(ready) && existsSync(socket),
    Boolean,
    "Rust engine ready",
  );
  const ownerReadyMs = performance.now() - ownerStarted;
  if (measure) {
    const evidence = resolve(h.artifact, "interaction.json");
    execFileSync(
      resolve(h.root, "dist/mcu-dev"),
      [
        "measure-interaction",
        "--fixture-state",
        resolve(h.privateDir, "fixture.json"),
        "--evidence",
        evidence,
      ],
      {
        env: {
          ...ownerEnv,
          MACOS_COMPUTER_USE_APP_PATH: resolve(appBinary(h.root), "../../.."),
        },
        cwd: h.root,
        timeout: 180_000,
        stdio: "inherit",
      },
    );
    const result = JSON.parse(await readFile(evidence, "utf8"));
    assert.equal(result.outcome, "passed");
    h.scenarios.push({
      scenario: "connected public observe, click and readback",
      ownerReadyMs,
      evidence: "interaction.json",
      ...result.summary,
    });
  } else {
    await verifyProductionCatalog(
      h.root,
      socket,
      h.fixture.pid,
      resolve(h.privateDir, "production-catalog.json"),
      h.readState,
    );
    h.scenarios.push({
      scenario: "public MCP catalog, native actions and image readback",
      evidence: "private/production-catalog.json",
    });
    await verifyProductionWorker(
      h.root,
      socket,
      h.fixture.pid,
      resolve(h.privateDir, "production-worker.json"),
    );
    h.scenarios.push({
      scenario: "native worker stdio and socket transport",
      evidence: "private/production-worker.json",
    });
  }
  if (headed) {
    await eventually(
      async () =>
        readFile(resolve(h.privateDir, "activity/history.json"), "utf8").catch(
          () => "",
        ),
      (value) => value.includes('"entries"'),
      "activity journal written",
    );
    const journal = JSON.parse(
      await readFile(resolve(h.privateDir, "activity/history.json"), "utf8"),
    );
    assert.equal(journal.schema, 1);
    assert(journal.entries.length > 0);
    assert(!JSON.stringify(journal).includes("Rust native value"));
    execFileSync("screencapture", [
      "-x",
      resolve(h.artifact, "rust-presentation.png"),
    ]);
    h.scenarios.push({
      scenario:
        "headed Rust presentation persists metadata without typed content",
      entries: journal.entries.length,
    });
  }
} catch (error) {
  failure = error;
} finally {
  try {
    await writeFile(stop, "stop\n");
    await eventually(
      async () => host.exitCode !== null || host.signalCode !== null,
      Boolean,
      "Rust engine stopped",
    );
    assert.equal(host.exitCode, 0, hostError);
  } catch (error) {
    if (host.exitCode === null && host.signalCode === null)
      host.kill("SIGTERM");
    failure ??= error;
  }
  try {
    await h.close(failure);
  } catch (error) {
    failure ??= error;
  }
}
if (failure) throw failure;
