import { phase1 } from "./waits-phase-01.js";
import { phase2 } from "./waits-phase-02.js";
import { phase3 } from "./waits-phase-03.js";
import {
  call,
  condition,
  event,
  helperBundle,
  readState,
} from "./waits-support.js";

export { call, condition, event, helperBundle, readState };

import type {
  CaseRecord,
  FixtureState,
  Json,
  Result,
} from "./waits-support.js";

export type { CaseRecord, FixtureState, Json, Result };

// Event-driven waits E2E: drives the real MCP server and a private signed worker daemon against
// an own fixture (e2e/WaitsFixture.swift) that changes UI on command and records change times.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/waits.ts
// Flags: --skip-visual skips ScreenCaptureKit cases (recorded as skipped, never as passed).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { foregroundTests, frontmostApp } from "./focus-guard.js";
import { privateForegroundPolicy } from "./foreground-policy-file.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const root = resolve(import.meta.dir, "..");
export const dir = resolve(root, `artifacts/waits-${Date.now()}`);
await mkdir(dir, { recursive: true });
export const skipVisual = process.argv.includes("--skip-visual");
// Steps that take focus or open the status menu run only on request (the user may be working).
export const foreground = foregroundTests;
export const userFront = frontmostApp();
// --only=<text> runs only matching cases (for iteration); the outcome is then "partial".
export const only = process.argv
  .find((item) => item.startsWith("--only="))
  ?.slice(7);
// A private daemon (own socket and launch lock) keeps this suite off the shared worker.
export const env = {
  ...process.env,
  // One stable staged path keeps a single Screen Recording approval (e2e/test-worker.ts).
  MACOS_COMPUTER_USE_APP_PATH: await stageTestWorker(root),
  MACOS_COMPUTER_USE_SOCKET_PATH: socketPath(),
  MACOS_COMPUTER_USE_WORKER_MODE: "daemon",
  // Foreground mode puts a companion fixture in front (case 20), so the private engine runs
  // under "always". The waits themselves must still never raise their target.
  ...(foreground
    ? {
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE:
          await privateForegroundPolicy(dir),
      }
    : {}),
} as Record<string, string>;

// biome-ignore lint/suspicious/noExplicitAny: wait results are dynamic JSON read by assertions.

export const cases: CaseRecord[] = [];
export const latencies: Record<string, unknown>[] = [];

// Fixture bundles: one binary, two bundle identities.
export const fixtureRoot = resolve(root, "build/waits-fixture");
export const binary = resolve(fixtureRoot, "waits-fixture");
await mkdir(fixtureRoot, { recursive: true });
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/WaitsFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "pipe" },
);
export const bundles: Record<string, string> = {};
for (const [file, bundleId, name] of [
  [
    "WaitsFixture",
    "dev.novnski.macos-computer-use.fixture.waits",
    "Waits Fixture",
  ],
  [
    "WaitsHelper",
    "dev.novnski.macos-computer-use.fixture.waits.helper",
    "Waits Helper",
  ],
] as const) {
  const contents = resolve(fixtureRoot, `${file}.app/Contents`);
  await mkdir(resolve(contents, "MacOS"), { recursive: true });
  await writeFile(
    resolve(contents, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>waits-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  execFileSync("cp", [binary, resolve(contents, "MacOS/waits-fixture")]);
  bundles[file] = resolve(fixtureRoot, `${file}.app`);
}

export const menuTool = resolve(dir, "menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuTool], {
  cwd: root,
  stdio: "pipe",
});

/** Presses the private worker's status menu through Accessibility, as the operator would. */
export function pressMenu(...titles: string[]): {
  ok: boolean;
  [key: string]: unknown;
} {
  const result = spawnSync(menuTool, ["menu", String(workerPid), ...titles], {
    encoding: "utf8",
  });
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { ok: false, stdout: result.stdout, stderr: result.stderr };
  }
}

export async function connect(name: string) {
  const client = new Client({ name, version: "0.1.0" });
  const transport = new StdioClientTransport({
    ...productLaunch(root, "mcp", env),
    stderr: "pipe",
  });
  await client.connect(transport);
  return client;
}

export let sequence = 0;
export async function command(state: string, ...parts: (string | number)[]) {
  const temporary = resolve(dir, `tmp-${++sequence}`);
  await writeFile(temporary, parts.join("\t"));
  await rename(temporary, `${state}.cmd.${sequence}`);
}

export async function launchFixture(state: string) {
  execFileSync("open", ["-g", "-n", bundles.WaitsFixture, "--args", state]);
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const current = await readState(state).catch(() => undefined);
    if (current?.pid) return current.pid;
    await Bun.sleep(50);
  }
  throw new Error("fixture did not start");
}
export async function run(
  name: string,
  body: () => Promise<Record<string, unknown> | undefined>,
) {
  const started = Date.now();
  if (only && !name.includes(only)) {
    cases.push({ name, status: "skipped", ms: 0 });
    return;
  }
  try {
    const details = await body();
    if (details?.skipped) {
      cases.push({
        name,
        status: "skipped",
        ms: Date.now() - started,
        details,
      });
      console.log(`SKIPPED ${name}: ${details.skipped}`);
      return;
    }
    if (details?.blocked) {
      cases.push({
        name,
        status: "blocked",
        ms: Date.now() - started,
        details,
      });
      console.log(`BLOCKED ${name}: ${details.blocked}`);
      return;
    }
    await resourcesClear(name);
    cases.push({ name, status: "passed", ms: Date.now() - started, details });
    console.log(`ok ${name}`);
  } catch (error) {
    cases.push({
      name,
      status: "failed",
      ms: Date.now() - started,
      error:
        error instanceof Error ? (error.stack ?? error.message) : String(error),
    });
    console.log(
      `FAILED ${name}: ${error instanceof Error ? error.message : error}`,
    );
  }
}

export let main!: Client;
export let watcher!: Client;
/** Until the worker's own count of active waits (any session) passes `until`, 5 s at most. */
export async function activeWaits(until: (active: number) => boolean) {
  const end = Date.now() + 5000;
  for (;;) {
    const waits = (await call(watcher, "macos_feedback")).data.waits;
    if (until(Number(waits?.active ?? 0)) || Date.now() > end) return;
    await Bun.sleep(50);
  }
}
/** Before a case starts its wait: an earlier case's wait can deregister up to 3 s after its reply
 * (MCP cancellation), and each case counts exactly its own. */
export const waitsIdle = () => activeWaits((active) => active === 0);
/** The wait just started is listed, instead of a pause. */
export const waitRegistered = () => activeWaits((active) => active >= 1);
export const resourceKeys = [
  "axObservers",
  "axRegistrations",
  "workspaceObservers",
  "screenStreams",
  "fileSources",
];
export const clearChecks: Record<string, unknown>[] = [];
export async function resourcesClear(label: string) {
  const started = Date.now();
  let waits: Record<string, number> = {};
  for (let i = 0; i < 100; i++) {
    const feedback = await call(watcher ?? main, "macos_feedback");
    waits = feedback.data.waits as Record<string, number>;
    if (waits.active === 0 && resourceKeys.every((key) => waits[key] === 0)) {
      clearChecks.push({ label, afterMs: Date.now() - started, waits });
      return waits;
    }
    await Bun.sleep(50);
  }
  throw new Error(
    `wait resources not released after ${label}: ${JSON.stringify(waits)}`,
  );
}

export const state = resolve(dir, "fixture.json");
export const companionState = resolve(dir, "companion.json");
export let pid = 0;
export let workerPid = 0;
export const pids: number[] = [];

/** Issues a delayed fixture change, waits, and records native and client-side latency. */
export async function timed(
  label: string,
  change: (string | number)[],
  eventName: string,
  args: Record<string, unknown>,
  client = main,
) {
  const before = Date.now();
  await command(state, ...change);
  const result = await call(client, "macos_wait", args);
  const returned = Date.now();
  assert.equal(result.ok, true, JSON.stringify(result.error ?? result.data));
  const changed = await event(state, eventName, before);
  const nativeMs = Number(result.data.matchedAtEpochMs) - changed.at;
  const clientMs = returned - changed.at;
  // A match before the change would be a false positive. The fixture stamps the time right after
  // making the change, so file/workspace events may be seen a few ms before that stamp.
  assert.ok(
    nativeMs >= -25,
    `matched ${nativeMs} ms before the fixture change`,
  );
  const row = {
    label,
    trigger: result.data.trigger,
    nativeLatencyMs: Math.round(nativeMs),
    clientLatencyMs: Math.round(clientMs),
    elapsedMs: result.data.elapsedMs,
    events: result.data.events,
  };
  latencies.push(row);
  return { result, changed, row };
}
export const target = () => String(pid);

export let outcome = "failed";
try {
  await phase1({
    get main() {
      return main;
    },
    set main(value) {
      main = value;
    },
    connect,
    get watcher() {
      return watcher;
    },
    set watcher(value) {
      watcher = value;
    },
    get workerPid() {
      return workerPid;
    },
    set workerPid(value) {
      workerPid = value;
    },
    cases,
    get pid() {
      return pid;
    },
    set pid(value) {
      pid = value;
    },
    launchFixture,
    state,
    pids,
    run,
    target,
    timed,
    bundles,
    dir,
    command,
    latencies,
  });
  await phase2({
    run,
    timed,
    target,
    state,
    skipVisual,
    command,
    get main() {
      return main;
    },
    set main(value) {
      main = value;
    },
    latencies,
    dir,
    foreground,
    launchFixture,
    companionState,
    pids,
    get pid() {
      return pid;
    },
    set pid(value) {
      pid = value;
    },
    get watcher() {
      return watcher;
    },
    set watcher(value) {
      watcher = value;
    },
    waitsIdle,
    waitRegistered,
    connect,
    resourcesClear,
    pressMenu,
    cases,
    userFront,
  });
  await phase3({
    state,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    cases,
    only,
  });
} catch (error) {
  cases.push({
    name: "suite",
    status: "failed",
    ms: 0,
    error:
      error instanceof Error ? (error.stack ?? error.message) : String(error),
  });
} finally {
  for (const item of [state, companionState])
    await command(item, "quit", 0).catch(() => {});
  await Bun.sleep(300);
  for (const id of pids) {
    try {
      const commandLine = execFileSync(
        "ps",
        ["-p", String(id), "-o", "command="],
        { encoding: "utf8" },
      );
      if (commandLine.includes(fixtureRoot)) process.kill(id, "SIGTERM");
    } catch {}
  }
  if (main) {
    await call(main, "turn_ended").catch(() => {});
    await main.close().catch(() => {});
    await watcher?.close().catch(() => {});
  }
  // Stop the private daemon (it refuses when tasks are active).
  try {
    const { queryWorker } = await import("../src/native.js");
    await queryWorker("shutdown_if_idle", env.MACOS_COMPUTER_USE_SOCKET_PATH);
  } catch (error) {
    cases.push({
      name: "daemon shutdown",
      status: "failed",
      ms: 0,
      error: String(error),
    });
  }
  const counts = {
    passed: cases.filter((item) => item.status === "passed").length,
    failed: cases.filter((item) => item.status === "failed").length,
    blocked: cases.filter((item) => item.status === "blocked").length,
  };
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        counts,
        evidence:
          "Real MCP server, private signed worker daemon and own AppKit fixture; changes are OS-delivered fixture timers, not physical input",
        latencies,
        clearChecks,
        cases,
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({ outcome, counts, artifact: resolve(dir, "result.json") }),
  );
  process.exit(outcome === "failed" ? 1 : 0);
}
