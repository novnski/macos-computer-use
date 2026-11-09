import { guardphase1 } from "./agent-desk-guardphase-01.js";
import { guardphase2 } from "./agent-desk-guardphase-02.js";
import { guardphase3 } from "./agent-desk-guardphase-03.js";
import {
  CURSOR_LAYER,
  causal,
  center,
  changed,
  deskDisplays,
  eventually,
  inside,
  moved,
  nudged,
  PRODUCT,
  resizedInPlace,
  same,
  systemAlert,
  VENDOR,
  windowById,
} from "./agent-desk-support.js";

export {
  CURSOR_LAYER,
  causal,
  center,
  changed,
  deskDisplays,
  eventually,
  inside,
  moved,
  nudged,
  PRODUCT,
  resizedInPlace,
  same,
  systemAlert,
  VENDOR,
  windowById,
};

import type {
  Check,
  DeskEvent,
  FixtureState,
  FixtureWindow,
  GuardStatus,
  Probe,
  ProbeWindow,
  Rect,
  Result,
} from "./agent-desk-support.js";

export type {
  Check,
  DeskEvent,
  FixtureState,
  FixtureWindow,
  GuardStatus,
  Probe,
  ProbeWindow,
  Rect,
  Result,
};

// Agent Desk E2E: one virtual display create/destroy cycle per run against an isolated worker.
// Normal: bun e2e/agent-desk.ts        Crash recovery: bun e2e/agent-desk.ts crash
// Focus guard only, no virtual display: bun e2e/agent-desk.ts guard
// Run under the shared suite lock; it attaches a display (screens may blink once).
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import { phase1 } from "./agent-desk-phase-01.js";
import { phase2 } from "./agent-desk-phase-02.js";
import { phase3 } from "./agent-desk-phase-03.js";
import {
  assertUserFocusKept,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

export const mode = process.argv.includes("crash")
  ? "crash"
  : process.argv.includes("guard")
    ? "guard"
    : "normal";
export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(
  root,
  `artifacts/agent-desk-${mode === "normal" ? "" : `${mode}-`}${stamp}`,
);
await mkdir(dir, { recursive: true });
export const socket = socketPath();
// The stable staged copy keeps the one Screen Recording approval (keyed by executable path).
export const workerApp = await stageTestWorker(root);
export const fixtureDir = resolve(root, "build/agent-desk-fixture");
export const binary = resolve(fixtureDir, "agent-desk-fixture");
export const fixtures = {
  windows: {
    id: "dev.novnski.macos-computer-use.fixture.agent-desk",
    path: resolve(fixtureDir, "Agent Desk Fixture.app"),
  },
  activator: {
    id: "dev.novnski.macos-computer-use.fixture.agent-desk.activator",
    path: resolve(fixtureDir, "Agent Desk Activator.app"),
  },
};
export const statePath = (id: string) =>
  resolve(fixtureDir, `${id}.state.json`);

export const checks: Check[] = [];
export const steps: unknown[] = [];
export const check = (name: string, ok: boolean, detail?: unknown) => {
  checks.push({ name, status: ok ? "pass" : "fail", detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  return ok;
};
export const note = (name: string, status: string, detail?: unknown) => {
  checks.push({ name, status, detail });
  console.log(`${status.toUpperCase()} ${name}`);
};

// Fixture apps: one binary in two bundles, plus its read-only probe mode.
await mkdir(fixtureDir, { recursive: true });
const fixtureMain = resolve(fixtureDir, "main.swift");
await copyFile(resolve(root, "e2e/AgentDeskFixture.swift"), fixtureMain);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    fixtureMain,
    "e2e/AgentDeskGeometry.swift",
    "-o",
    binary,
  ],
  { cwd: root, stdio: "pipe" },
);
for (const [name, fixture] of [
  ["Agent Desk Fixture", fixtures.windows],
  ["Agent Desk Activator", fixtures.activator],
] as const) {
  await mkdir(resolve(fixture.path, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(fixture.path, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${fixture.id}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>agent-desk-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  await copyFile(
    binary,
    resolve(fixture.path, "Contents/MacOS/agent-desk-fixture"),
  );
  await rm(statePath(fixture.id), { force: true });
}
export const probe = (): Probe =>
  JSON.parse(execFileSync(binary, ["--probe"], { encoding: "utf8" }));
/** Places the hardware pointer and reads it back (guest only; posts no input event). */
export const warp = (x: number, y: number) =>
  JSON.parse(
    execFileSync(binary, ["--warp", String(x), String(y)], {
      encoding: "utf8",
    }),
  ) as { status: number; pointer: { x: number; y: number } };
/** Processes holding the desk owner lock next to `journalPath` (diagnostic evidence only). */
export function lockHolders(journalPath: string) {
  const lock = resolve(journalPath, "../owner.lock");
  const run = (file: string, args: string[]) => {
    try {
      return execFileSync(file, args, { encoding: "utf8" }).trim();
    } catch (error) {
      return String((error as { stdout?: string }).stdout ?? "").trim();
    }
  };
  const pids = run("/usr/sbin/lsof", ["-t", "--", lock])
    .split(/\s+/)
    .filter(Boolean);
  return {
    lock,
    pids,
    processes: pids.length
      ? run("/bin/ps", ["-o", "pid=,lstart=,command=", "-p", pids.join(",")])
      : "",
  };
}
export const pngStats = (file: string, rgb: number[]) =>
  JSON.parse(
    execFileSync(binary, ["--png-stats", file, ...rgb.map(String)], {
      encoding: "utf8",
    }),
  ) as { width: number; height: number; fractionNear: number; mean: number[] };
export async function fixtureState(
  id: string,
): Promise<FixtureState | undefined> {
  try {
    return JSON.parse(await readFile(statePath(id), "utf8"));
  } catch {
    return undefined;
  }
}
export const command = (id: string, text: string) =>
  writeFile(`${statePath(id)}.cmd`, text);

export const nowhere: Rect = { x: -1e9, y: -1e9, width: 0, height: 0 };

/**
 * Windows present in both snapshots whose bounds changed (cursor sprites excluded), except a
 * window that kept its origin and changed width and height by under 2 %: the VM's own Terminal
 * snaps its width to whole columns (about 1 %) when the display list changes, which failed this
 * check once in gate-a5787ea. Those are returned by `resizedInPlace` and noted.
 */

/** The Screen Recording re-confirmation and similar alerts can take focus during a run. */

/** Look windows up by the number the fixture itself reports (apps own other layer-0 windows too). */

export const env = Object.fromEntries(
  Object.entries({
    ...process.env,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
    // The replacement must recover this run's journal, even when other engines are active.
    MACOS_COMPUTER_USE_DESKTOP_STATE_DIR: resolve(dir, "desktop-state"),
  }).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && entry[0] !== "MACOS_COMPUTER_USE_WORKER_MODE",
  ),
);
async function connectClient() {
  const next = new Client({ name: "agent-desk-e2e", version: "1" });
  await next.connect(
    new StdioClientTransport({
      ...productLaunch(root, "mcp", env),
      stderr: "pipe",
    }),
  );
  return next;
}
export let client = await connectClient();
/** A new MCP session, the way a client restarts its server; `mcu mcp` starts a worker if none answers. */
export async function reconnect() {
  await client.close().catch(() => {});
  client = await connectClient();
}

export async function call(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const response = await client.callTool({ name, arguments: args });
  const structured = response.structuredContent as Result | undefined;
  const result: Result = structured
    ? {
        ok: structured.ok,
        data: structured.data ?? {},
        error: structured.error,
      }
    : { ok: !response.isError, data: {} };
  steps.push({ name, args, result });
  return result;
}
export const desk = (action: string, extra: Record<string, unknown> = {}) =>
  call("macos_agent_desk", { action, ...extra });

export const events: DeskEvent[] = [];
export const collect = (result: Result) => {
  const list = [
    ...((result.data.agentDeskEvents as DeskEvent[] | undefined) ?? []),
    ...((result.data.focusGuardEvents as DeskEvent[] | undefined) ?? []),
  ];
  events.push(...list);
  return list;
};

export const guardStatus = async () =>
  (await call("macos_feedback")).data.focusGuard as GuardStatus;

/** Presses a fixture button through AXPress in the background (an agent input action). */
export async function pressButton(app: string, title: string) {
  const observed = await call("macos_observe", { app, limit: 200 });
  const elements = (observed.data.elements ?? []) as {
    elementId: string;
    role: string;
    title: string;
  }[];
  const button = elements.find(
    (e) => e.role === "AXButton" && e.title === title,
  );
  if (!button) throw new Error(`${title} button missing in ${app}`);
  return await call("macos_click", {
    observationId: observed.data.observationId,
    elementId: button.elementId,
  });
}
/** Focus guard without a virtual display. Focus-taking steps need MACOS_COMPUTER_USE_E2E_FOREGROUND=1. */
export async function guardMode() {
  const { aPid, userFront } = await guardphase1({
    guardStatus,
    check,
    fixtures,
    fixtureState,
    fixturePids,
    call,
    pressButton,
    collect,
    desk,
    events,
    probe,
  });
  await guardphase2({
    foreground,
    note,
    pressButton,
    fixtures,
    fixtureState,
    userFront,
    collect,
    desk,
    events,
    aPid,
    check,
    guardStatus,
    command,
    call,
    probe,
  });
  await guardphase3({ note, call, guardStatus, check });
}

export let outcome = "failed";
export let failure: string | undefined;
export let workerPid = 0;
export const fixturePids = new Set<number>();
export let restoreApp: string | undefined;
// Steps that take focus from the user's app run only on request; otherwise they are skipped.
export const foreground = foregroundTests;
export const suiteFront = frontmostApp();
try {
  const { screenRecording } = await phase1({
    call,
    get workerPid() {
      return workerPid;
    },
    set workerPid(value) {
      workerPid = value;
    },
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
  });
  await phase2({
    mode,
    guardMode,
    desk,
    collect,
    note,
    check,
    deskDisplays,
    probe,
    get restoreApp() {
      return restoreApp;
    },
    set restoreApp(value) {
      restoreApp = value;
    },
    fixtures,
    eventually,
    fixtureState,
    fixturePids,
    call,
    windowById,
    steps,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    same,
    moved,
    resizedInPlace,
    inside,
    screenRecording,
    client,
    dir,
    pngStats,
    command,
    events,
    nowhere,
    systemAlert,
    foreground,
    pressButton,
    warp,
    lockHolders,
    reconnect,
    get workerPid() {
      return workerPid;
    },
    set workerPid(value) {
      workerPid = value;
    },
  });
  await phase3({
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
    checks,
  });
} catch (error) {
  failure = error instanceof Error ? error.stack : String(error);
  console.error(failure);
} finally {
  // Never leave the desk behind, even after a failed assertion.
  await desk("disable", { force: true }).catch(() => {});
  if (foreground && restoreApp && probe().frontmost.bundleId !== restoreApp)
    await call("macos_activate_app", { app: restoreApp }).catch(() => {});
  for (const fixture of [fixtures.windows, fixtures.activator]) {
    const state = await fixtureState(fixture.id);
    if (state) {
      await writeFile(
        resolve(dir, `${fixture.id}.state.json`),
        JSON.stringify(state, null, 2),
      );
      try {
        process.kill(state.pid, "SIGTERM");
      } catch {}
    }
  }
  await client.close().catch(() => {});
  const { queryWorker } = await import("../src/native.js");
  await queryWorker("shutdown_if_idle", socket).catch(() => {
    try {
      if (workerPid) process.kill(workerPid, "SIGTERM");
    } catch {}
  });
  await sleep(500);
  const leftover = deskDisplays(probe());
  if (leftover.length)
    checks.push({
      name: "no virtual display after cleanup",
      status: "fail",
      detail: leftover,
    });
  try {
    const kept = assertUserFocusKept(suiteFront, "agent-desk");
    checks.push({
      name: "no test app took the user's focus",
      status: kept.userSwitched ? "warn" : "pass",
      detail: { before: suiteFront, ...kept },
    });
  } catch (error) {
    checks.push({
      name: "no test app took the user's focus",
      status: "fail",
      detail: String(error),
    });
  }
  const counts = Object.fromEntries(
    [...new Set(checks.map((c) => c.status))].map((status) => [
      status,
      checks.filter((c) => c.status === status).length,
    ]),
  );
  if (outcome === "passed" && counts.fail) outcome = "failed";
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        outcome,
        mode,
        failure,
        counts,
        observedAt: new Date().toISOString(),
        checks,
        events,
        steps,
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ outcome, mode, counts, artifact: dir }));
  process.exit(outcome === "passed" ? 0 : 1);
}
