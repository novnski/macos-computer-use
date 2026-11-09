// Desktop topology and background window operations against real AppKit fixture windows,
// the isolated signed worker and the real MCP server. Failure modes: docs/features/topology.md.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/topology.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { productLaunch } from "../scripts/product-entrypoints.js";
import {
  assertUserFocusKept,
  type FrontmostApp,
  frontmostApp,
} from "./focus-guard.js";
import { privateForegroundPolicy } from "./foreground-policy-file.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";
import { phase1 } from "./topology-phase-01.js";
import { phase2 } from "./topology-phase-02.js";
import { phase3 } from "./topology-phase-03.js";
import { phase4 } from "./topology-phase-04.js";
import { phase5 } from "./topology-phase-05.js";
import { phase6 } from "./topology-phase-06.js";

export type Rect = { x: number; y: number; width: number; height: number };
export type CGBounds = { X: number; Y: number; Width: number; Height: number };
export type FixtureWindow = {
  title: string;
  windowNumber: number;
  frame: Rect;
  minimized: boolean;
  fullScreen: boolean;
  visible: boolean;
  onActiveSpace: boolean;
  key: boolean;
  screen: number;
  order: number;
};
export type FixtureState = {
  pid: number;
  bundleId: string;
  active: boolean;
  closed: string[];
  windows: FixtureWindow[];
};
export type Snapshot = {
  onScreenWindowOrder: number[];
  windows: {
    windowId: number;
    pid: number;
    owner: string;
    bounds: CGBounds;
    onScreen: boolean;
  }[];
  screens: {
    displayId: number;
    frame: Rect;
    visibleFrame: Rect;
    scale: number;
    name: string;
  }[];
  frontmostPid: number;
  pointer: { x: number; y: number };
};
export type WindowJSON = {
  windowId: number | null;
  match: string;
  title: string;
  frame: Rect | null;
  displayId: number | null;
  minimized: boolean;
  fullScreen: boolean;
  resizable: boolean;
  movable: boolean;
  onScreen?: boolean;
  spaceIds?: number[] | null;
};

export const root = resolve(import.meta.dir, "..");
export const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export const dir = resolve(root, `artifacts/topology-${stamp}`);
await mkdir(dir, { recursive: true });
export const binary = resolve(dir, "topology-fixture");
export const compile = spawnSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/TopologyFixture.swift",
    "-o",
    binary,
  ],
  { cwd: root, encoding: "utf8" },
);
await writeFile(resolve(dir, "compile.log"), compile.stdout + compile.stderr);
assert.equal(compile.status, 0, `Fixture compile failed; see ${dir}`);
export async function bundle(name: string, bundleId: string) {
  const app = resolve(root, `build/${name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>topology-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  await copyFile(binary, resolve(app, "Contents/MacOS/topology-fixture"));
  return app;
}
export const fixtureApp = await bundle(
  "macOS Computer Use Topology Fixture",
  "dev.novnski.macos-computer-use.fixture.topology",
);
export const frontApp = await bundle(
  "macOS Computer Use Topology Front",
  "dev.novnski.macos-computer-use.fixture.topology.front",
);
// Launched by macos_start_app (no arguments), so its state path ships inside the bundle.
export const placementApp = await bundle(
  "macOS Computer Use Topology Placement",
  "dev.novnski.macos-computer-use.fixture.topology.placement",
);
export const placementStatePath = resolve(dir, "placement.json");
await mkdir(resolve(placementApp, "Contents/Resources"), { recursive: true });
await writeFile(
  resolve(placementApp, "Contents/Resources/state-path.txt"),
  placementStatePath,
);
export const menuHelper = resolve(dir, "status-menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuHelper], {
  cwd: root,
});

// One stable worker path keeps the single Screen Recording approval (e2e/test-worker.ts).
await stageTestWorker(root);
// Foreground steps (activating the companion app, full screen Space switches, opening the status
// menu) disturb a user working on this Mac; they run only when explicitly requested.
export const foreground = process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND === "1";
export const skipped: string[] = [];
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
// Foreground mode activates its own front fixture, so the private engine runs under "always".
if (foreground)
  process.env.MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE =
    await privateForegroundPolicy(dir);
export const { NativeWorker, queryWorker } = await import("../src/native.js");
export const control = new NativeWorker();
export const client = new Client({ name: "topology-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    ...productLaunch(root, "mcp", process.env as Record<string, string>),
    stderr: "pipe",
  }),
);

export const records: Record<string, unknown>[] = [];
export const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
export function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  assert.ok(ok, `${name}: ${JSON.stringify(detail)}`);
}
export type Output = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
export async function call(
  name: string,
  args: Record<string, unknown> = {},
  expectedError?: string,
) {
  let result = await client.callTool({ name, arguments: args });
  let output = result.structuredContent as Output | undefined;
  // The user works on this Mac: their input to a fixture window makes the worker refuse window
  // operations before any write. Re-read (explicit state read), then retry a bounded number of
  // times. A refusal after a write ("may already have changed") is never retried.
  for (
    let attempt = 0;
    name === "macos_window" &&
    attempt < 6 &&
    [
      "user_interaction_active",
      "user_intervention_requires_observation",
    ].includes(output?.error?.code ?? "") &&
    !output?.error?.message.includes("may already have changed");
    attempt++
  ) {
    records.push({ name, args, interventionRefusal: output?.error, attempt });
    await Bun.sleep(1000);
    await client.callTool({
      name,
      arguments: { app: args.app, operation: "get" },
    });
    result = await client.callTool({ name, arguments: args });
    output = result.structuredContent as Output | undefined;
  }
  records.push({
    name,
    args,
    output:
      name === "macos_layout" && output?.data
        ? {
            ...output,
            data: {
              ...output.data,
              windows: `[${(output.data.windows as unknown[]).length} windows]`,
            },
          }
        : (output ?? result.content),
  });
  if (expectedError) {
    assert.equal(result.isError, true, JSON.stringify(output));
    assert.equal(output?.error?.code, expectedError, JSON.stringify(output));
  } else
    assert.notEqual(
      result.isError,
      true,
      JSON.stringify(output ?? result.content),
    );
  return output?.data ?? {};
}
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
  timeout = 8000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  let value = await read();
  while (!matches(value)) {
    if (Date.now() > deadline)
      throw new Error(`Timed out: ${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(100);
    value = await read();
  }
  return value;
}
export const fixtureStatePath = resolve(dir, "fixture.json");
export const frontStatePath = resolve(dir, "front.json");
export async function state(path: string): Promise<FixtureState> {
  return JSON.parse(await readFile(path, "utf8").catch(() => "{}"));
}
export const fixtureState = () => state(fixtureStatePath);
export function snapshot(): Snapshot {
  return JSON.parse(execFileSync(binary, ["--snapshot"], { encoding: "utf8" }));
}
export function near(a: Rect, b: Rect, tolerance = 1) {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}
export const cgRect = (b: CGBounds): Rect => ({
  x: b.X,
  y: b.Y,
  width: b.Width,
  height: b.Height,
});

export let outcome: "passed" | "failed" | "blocked" = "failed";
export let failure: string | undefined;
export let restoreApp: string | undefined;
export let fixturePid = 0;
export let frontPid = 0;
export let workerPid = 0;
export let suiteFrontmostBefore = 0;
export const userFront: FrontmostApp = frontmostApp();
export let placementPid = 0;
export let suiteFrontmostAfter = 0;
export const otherChanges: Record<string, unknown>[] = [];
try {
  const { app, initial, byTitle, displays, layoutWindows, user, twinA, twinB } =
    await phase1({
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
      get suiteFrontmostBefore() {
        return suiteFrontmostBefore;
      },
      set suiteFrontmostBefore(value) {
        suiteFrontmostBefore = value;
      },
      get restoreApp() {
        return restoreApp;
      },
      set restoreApp(value) {
        restoreApp = value;
      },
      foreground,
      frontApp,
      frontStatePath,
      get frontPid() {
        return frontPid;
      },
      set frontPid(value) {
        frontPid = value;
      },
      until,
      state,
      skipped,
      fixtureApp,
      fixtureStatePath,
      get fixturePid() {
        return fixturePid;
      },
      set fixturePid(value) {
        fixturePid = value;
      },
      fixtureState,
      check,
      userFront,
      snapshot,
      dir,
      near,
    });
  let { guarded, windowOp, main, original, result, fixture, constrained } =
    await phase2({
      twinA,
      twinB,
      call,
      app,
      check,
      get fixturePid() {
        return fixturePid;
      },
      set fixturePid(value) {
        fixturePid = value;
      },
      get frontPid() {
        return frontPid;
      },
      set frontPid(value) {
        frontPid = value;
      },
      get workerPid() {
        return workerPid;
      },
      set workerPid(value) {
        workerPid = value;
      },
      get placementPid() {
        return placementPid;
      },
      set placementPid(value) {
        placementPid = value;
      },
      foreground,
      records,
      until,
      snapshot,
      fixtureState,
      near,
      cgRect,
      otherChanges,
      byTitle,
      initial,
    });
  const {
    fixed,
    placementLayout,
    focusDisplay,
    agentDisplay,
    placementState,
    started,
  } = await phase3({
    get result() {
      return result;
    },
    set result(value) {
      result = value;
    },
    guarded,
    windowOp,
    constrained,
    check,
    near,
    byTitle,
    fixtureState,
    initial,
    displays,
    layoutWindows,
    get fixturePid() {
      return fixturePid;
    },
    set fixturePid(value) {
      fixturePid = value;
    },
    main,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    until,
    call,
    original,
    records,
    user,
    state,
    placementStatePath,
    placementApp,
    get placementPid() {
      return placementPid;
    },
    set placementPid(value) {
      placementPid = value;
    },
  });
  const { raised } = await phase4({
    started,
    call,
    placementApp,
    check,
    placementLayout,
    agentDisplay,
    placementState,
    displays,
    focusDisplay,
    get placementPid() {
      return placementPid;
    },
    set placementPid(value) {
      placementPid = value;
    },
    records,
    guarded,
    placementStatePath,
    until,
    near,
    skipped,
    byTitle,
    fixtureState,
    windowOp,
    main,
    get result() {
      return result;
    },
    set result(value) {
      result = value;
    },
    twinB,
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    twinA,
  });
  await phase5({
    get fixture() {
      return fixture;
    },
    set fixture(value) {
      fixture = value;
    },
    check,
    raised,
    get result() {
      return result;
    },
    set result(value) {
      result = value;
    },
    twinA,
    records,
    foreground,
    byTitle,
    fixtureState,
    guarded,
    windowOp,
    main,
    until,
    near,
    skipped,
    fixed,
    initial,
    call,
    app,
    twinB,
    client,
    displays,
  });
  await phase6({
    foreground,
    menuHelper,
    get workerPid() {
      return workerPid;
    },
    set workerPid(value) {
      workerPid = value;
    },
    check,
    until,
    control,
    byTitle,
    fixtureState,
    windowOp,
    fixed,
    call,
    near,
    skipped,
    otherChanges,
    get outcome() {
      return outcome;
    },
    set outcome(value) {
      outcome = value;
    },
  });
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
  if ((outcome as string) !== "blocked") outcome = "failed";
  process.exitCode = 1;
} finally {
  await client.callTool({ name: "turn_ended", arguments: {} }).catch(() => {});
  if (foreground && restoreApp)
    await client
      .callTool({
        name: "macos_activate_app",
        arguments: { app: restoreApp },
      })
      .catch(() => {});
  for (const [pid, path] of [
    [fixturePid, fixtureApp],
    [frontPid, frontApp],
    [placementPid, placementApp],
  ] as const) {
    if (!pid) continue;
    const command = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
    }).stdout;
    if (command.includes(path)) process.kill(pid, "SIGTERM");
  }
  // A test app must never take the user's focus; the user switching apps is reported only.
  await Bun.sleep(500);
  let userSwitched = false;
  try {
    const kept = assertUserFocusKept(userFront, "topology suite");
    userSwitched = kept.userSwitched;
    suiteFrontmostAfter = kept.after.pid;
  } catch (error) {
    suiteFrontmostAfter = frontmostApp().pid;
    if (!foreground) {
      outcome = "failed";
      failure = `${failure ?? ""}\n${String(error)}`.trim();
      process.exitCode = 1;
    }
  }
  records.push({
    suiteFocus: { before: userFront, after: suiteFrontmostAfter, userSwitched },
  });
  await client.close().catch(() => {});
  // Never launches a worker just to stop it.
  await queryWorker(
    "shutdown_if_idle",
    process.env.MACOS_COMPUTER_USE_SOCKET_PATH,
  ).catch(() => {});
  control.close();
  const summary = {
    outcome,
    failure,
    observedAt: new Date().toISOString(),
    passedChecks: checks.filter((c) => c.ok).length,
    failedChecks: checks.filter((c) => !c.ok).length,
    mode: foreground ? "foreground" : "background",
    frontmost: { before: suiteFrontmostBefore, after: suiteFrontmostAfter },
    skipped,
    checks,
    otherChanges,
    records,
  };
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(summary, null, 2),
  );
  console.log(
    JSON.stringify({
      outcome,
      passedChecks: summary.passedChecks,
      failedChecks: summary.failedChecks,
      artifact: resolve(dir, "result.json"),
    }),
  );
}
