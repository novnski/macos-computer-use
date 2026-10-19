// Desktop topology and background window operations against real AppKit fixture windows,
// the isolated signed worker and the real MCP server. Failure modes: docs/features/topology.md.
// Repeat: bun run build && lockf -t 5400 -k ~/Library/Caches/macos-computer-use/e2e-suite.lock bun e2e/topology.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type FrontmostApp,
  frontmostApp,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

type Rect = { x: number; y: number; width: number; height: number };
type CGBounds = { X: number; Y: number; Width: number; Height: number };
type FixtureWindow = {
  title: string;
  windowNumber: number;
  frame: Rect;
  minimized: boolean;
  fullScreen: boolean;
  visible: boolean;
  onActiveSpace: boolean;
  screen: number;
  order: number;
};
type FixtureState = {
  pid: number;
  bundleId: string;
  active: boolean;
  closed: string[];
  windows: FixtureWindow[];
};
type Snapshot = {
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
type WindowJSON = {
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

const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(root, `artifacts/topology-${stamp}`);
await mkdir(dir, { recursive: true });
const binary = resolve(dir, "topology-fixture");
const compile = spawnSync(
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
async function bundle(name: string, bundleId: string) {
  const app = resolve(root, `build/${name}.app`);
  await mkdir(resolve(app, "Contents/MacOS"), { recursive: true });
  await writeFile(
    resolve(app, "Contents/Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>${name}</string><key>CFBundleExecutable</key><string>topology-fixture</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`,
  );
  await copyFile(binary, resolve(app, "Contents/MacOS/topology-fixture"));
  return app;
}
const fixtureApp = await bundle(
  "macOS Computer Use Topology Fixture",
  "dev.novnski.macos-computer-use.fixture.topology",
);
const frontApp = await bundle(
  "macOS Computer Use Topology Front",
  "dev.novnski.macos-computer-use.fixture.topology.front",
);
// Launched by macos_start_app (no arguments), so its state path ships inside the bundle.
const placementApp = await bundle(
  "macOS Computer Use Topology Placement",
  "dev.novnski.macos-computer-use.fixture.topology.placement",
);
const placementStatePath = resolve(dir, "placement.json");
await mkdir(resolve(placementApp, "Contents/Resources"), { recursive: true });
await writeFile(
  resolve(placementApp, "Contents/Resources/state-path.txt"),
  placementStatePath,
);
const menuHelper = resolve(dir, "status-menu");
execFileSync("xcrun", ["swiftc", "e2e/SetupAX.swift", "-o", menuHelper], {
  cwd: root,
});

// One stable worker path keeps the single Screen Recording approval (e2e/test-worker.ts).
await stageTestWorker(root);
// Foreground steps (activating the companion app, full screen Space switches, opening the status
// menu) disturb a user working on this Mac; they run only when explicitly requested.
const foreground = process.env.MACOS_COMPUTER_USE_E2E_FOREGROUND === "1";
const skipped: string[] = [];
process.env.MACOS_COMPUTER_USE_SOCKET_PATH = socketPath();
process.env.MACOS_COMPUTER_USE_WORKER_MODE = "daemon";
const { NativeWorker, queryWorker } = await import("../src/native.js");
const control = new NativeWorker();
const client = new Client({ name: "topology-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    stderr: "pipe",
    env: process.env as Record<string, string>,
  }),
);

const records: Record<string, unknown>[] = [];
const checks: { name: string; ok: boolean; detail?: unknown }[] = [];
function check(name: string, ok: boolean, detail?: unknown) {
  checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  assert.ok(ok, `${name}: ${JSON.stringify(detail)}`);
}
type Output = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
async function call(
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
async function until<T>(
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
const fixtureStatePath = resolve(dir, "fixture.json");
const frontStatePath = resolve(dir, "front.json");
async function state(path: string): Promise<FixtureState> {
  return JSON.parse(await readFile(path, "utf8").catch(() => "{}"));
}
const fixtureState = () => state(fixtureStatePath);
function snapshot(): Snapshot {
  return JSON.parse(execFileSync(binary, ["--snapshot"], { encoding: "utf8" }));
}
function near(a: Rect, b: Rect, tolerance = 1) {
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}
const cgRect = (b: CGBounds): Rect => ({
  x: b.X,
  y: b.Y,
  width: b.Width,
  height: b.Height,
});

let outcome: "passed" | "failed" | "blocked" = "failed";
let failure: string | undefined;
let restoreApp: string | undefined;
let fixturePid = 0;
let frontPid = 0;
let workerPid = 0;
let suiteFrontmostBefore = 0;
const userFront: FrontmostApp = frontmostApp();
let placementPid = 0;
let suiteFrontmostAfter = 0;
const otherChanges: Record<string, unknown>[] = [];
try {
  const permissions = await call("macos_permissions");
  workerPid = Number(permissions.pid);
  if (permissions.accessibility !== true) {
    outcome = "blocked";
    throw new Error(
      "Accessibility permission is missing for the build worker; UI verification blocked",
    );
  }
  suiteFrontmostBefore = Number(permissions.frontmostPid);
  const apps = (await call("macos_list_apps")).apps as {
    bundleId: string;
    isFrontmost: boolean;
  }[];
  restoreApp = apps.find((item) => item.isFrontmost)?.bundleId;
  // Launched without activation; the companion exists only to be made frontmost.
  if (foreground) {
    execFileSync("open", ["-g", "-n", frontApp, "--args", frontStatePath]);
    frontPid = (
      await until(
        () => state(frontStatePath),
        (v) => v.pid > 0 && v.windows?.[0]?.windowNumber > 0,
        "front fixture started",
      )
    ).pid;
  } else
    skipped.push(
      "companion app made frontmost: the user's own frontmost app is kept and must not change",
    );
  execFileSync("open", ["-g", "-n", fixtureApp, "--args", fixtureStatePath]);
  fixturePid = (
    await until(
      fixtureState,
      (v) =>
        v.pid > 0 &&
        v.windows?.length === 6 &&
        v.windows.every((w) => w.windowNumber > 0 && w.visible),
      "topology fixture started",
    )
  ).pid;
  const app = String(fixturePid);
  if (foreground) {
    await call("macos_activate_app", { app: String(frontPid) });
    await until(
      () => call("macos_permissions"),
      (v) => v.frontmostPid === frontPid,
      "front fixture is frontmost",
    );
  }
  // The app that must stay frontmost through every window operation.
  const keptFront = foreground ? frontPid : suiteFrontmostBefore;
  const afterLaunch = Number((await call("macos_permissions")).frontmostPid);
  check(
    "background launch did not activate the fixture",
    afterLaunch !== fixturePid,
    { afterLaunch, keptFront },
  );
  if (!foreground) assertUserFocusKept(userFront, "fixture launch");
  // AX publishes the windows shortly after the process starts.
  await until(
    () => call("macos_window", { app, operation: "get" }),
    (v) =>
      (v.windows as WindowJSON[]).filter((w) => w.windowId !== null).length ===
      6,
    "six fixture windows resolved through Accessibility",
  );
  const initial = await fixtureState();
  const byTitle = (s: FixtureState, title: string) => {
    const found = s.windows.find((w) => w.title === title);
    assert.ok(found, `fixture window ${title}`);
    return found;
  };
  await state(frontStatePath);

  // Layout shape against an independent NSScreen/CGWindowList read in the fixture process.
  const oracle = snapshot();
  const layout = await call("macos_layout", { limit: 1000 });
  await writeFile(resolve(dir, "layout.json"), JSON.stringify(layout, null, 2));
  const displays = layout.displays as {
    displayId: number;
    bounds: Rect;
    visibleFrame: Rect | null;
    scale: number;
    isMain: boolean;
    name: string;
    currentSpaceId?: number;
  }[];
  check(
    "display count matches NSScreen",
    displays.length === oracle.screens.length,
    {
      displays: displays.length,
      screens: oracle.screens.length,
    },
  );
  check(
    "exactly one main display",
    displays.filter((d) => d.isMain).length === 1,
  );
  for (const screen of oracle.screens) {
    const display = displays.find((d) => d.displayId === screen.displayId);
    check(
      `display ${screen.displayId} bounds and visible frame`,
      Boolean(
        display &&
          near(display.bounds, screen.frame) &&
          display.visibleFrame &&
          near(display.visibleFrame, screen.visibleFrame) &&
          display.scale === screen.scale,
      ),
      { display, screen },
    );
    const v = display?.visibleFrame as Rect;
    const b = display?.bounds as Rect;
    check(
      `display ${screen.displayId} visible frame inside bounds`,
      v.x >= b.x - 0.5 &&
        v.y >= b.y - 0.5 &&
        v.x + v.width <= b.x + b.width + 0.5 &&
        v.y + v.height <= b.y + b.height + 0.5,
    );
  }
  const spaces = layout.spaces as {
    available: boolean;
    displays: { displayIds: number[]; currentSpaceId: number }[];
  };
  check(
    "Spaces read per display (private SkyLight API present here)",
    spaces.available &&
      displays.every((d) =>
        spaces.displays.some((s) => s.displayIds.includes(d.displayId)),
      ),
    spaces,
  );
  const layoutWindows = layout.windows as {
    windowId: number;
    pid: number;
    bounds: Rect;
    displayId: number | null;
    zIndex: number | null;
    spaceIds: number[] | null;
    onScreen: boolean;
  }[];
  for (const w of initial.windows) {
    const row = layoutWindows.find((item) => item.windowId === w.windowNumber);
    check(
      `layout lists ${w.title} on its display`,
      Boolean(
        row &&
          row.pid === fixturePid &&
          near(row.bounds, w.frame) &&
          row.displayId === w.screen &&
          row.onScreen &&
          (row.spaceIds?.length ?? 0) > 0,
      ),
      { row, fixture: w },
    );
  }
  const user = layout.user as {
    frontmostApp: { pid: number };
    focusedWindow: {
      windowId: number;
      displayId: number;
      source: string;
    } | null;
    pointer: { x: number; y: number };
    pointerDisplayId: number | null;
  };
  if (foreground) {
    const front = await state(frontStatePath);
    const frontRow = layoutWindows.find(
      (item) => item.windowId === front.windows[0].windowNumber,
    );
    check(
      "front fixture window is above every topology fixture window",
      initial.windows.every((w) => {
        const z = layoutWindows.find(
          (item) => item.windowId === w.windowNumber,
        )?.zIndex;
        return z != null && frontRow?.zIndex != null && frontRow.zIndex < z;
      }),
    );
    check(
      "user frontmost app and focused window",
      user.frontmostApp.pid === frontPid &&
        user.focusedWindow?.windowId === front.windows[0].windowNumber &&
        user.focusedWindow?.source === "accessibility",
      user,
    );
  } else {
    // The user's own app: its focused window, when it has one, is one of its listed windows.
    const focusedRow = layoutWindows.find(
      (item) => item.windowId === user.focusedWindow?.windowId,
    );
    check(
      "user frontmost app and focused window",
      user.frontmostApp.pid === keptFront &&
        (user.focusedWindow === null || focusedRow?.pid === keptFront),
      { user, focusedRow },
    );
  }
  const pointerScreen = oracle.screens.find(
    (s) =>
      oracle.pointer.x >= s.frame.x &&
      oracle.pointer.x < s.frame.x + s.frame.width &&
      oracle.pointer.y >= s.frame.y &&
      oracle.pointer.y < s.frame.y + s.frame.height,
  );
  check(
    "pointer display",
    user.pointerDisplayId === (pointerScreen?.displayId ?? null),
    { user, pointer: oracle.pointer },
  );
  const small = await call("macos_layout", { limit: 3 });
  check(
    "layout output is bounded",
    (small.windows as unknown[]).length === 3 && small.truncated === true,
  );

  // R5: identical frames resolve to exact window IDs.
  const twinA = byTitle(initial, "Twin A");
  const twinB = byTitle(initial, "Twin B");
  check(
    "twins really share one frame",
    near(twinA.frame, twinB.frame, 0) &&
      twinA.windowNumber !== twinB.windowNumber,
    { twinA, twinB },
  );
  for (const twin of [twinA, twinB]) {
    const got = await call("macos_window", {
      app,
      operation: "get",
      windowId: twin.windowNumber,
    });
    const window = got.window as WindowJSON;
    check(
      `${twin.title} resolves to its own AX window`,
      window.title === twin.title && window.match === "window_id",
      window,
    );
  }
  // Every mutation: the frontmost app stays frontmost, the target never activates, the pointer
  // stays put, other apps' windows keep their frames (independent CGWindowList read).
  const ownPids = () =>
    new Set([fixturePid, frontPid, workerPid, placementPid]);
  const currentSpaces = async () =>
    JSON.stringify(
      (
        (await call("macos_layout", { limit: 1 })).displays as {
          displayId: number;
          currentSpaceId?: number;
        }[]
      ).map((d) => [d.displayId, d.currentSpaceId]),
    );
  async function guarded<T>(
    label: string,
    body: () => Promise<T>,
    // spaceSwitch: full screen with allowSpaceSwitch, which changes the Space and the frontmost app.
    options: {
      spaces?: boolean;
      targetActivates?: boolean;
      spaceSwitch?: boolean;
    } = {},
  ): Promise<T> {
    let before = await call("macos_permissions");
    const focusBefore = frontmostApp();
    const spacesBefore =
      options.spaces === false || options.spaceSwitch
        ? ""
        : await currentSpaces();
    if (foreground && before.frontmostPid !== frontPid) {
      // A system alert (for example macOS's capture consent) can take focus between steps.
      records.push({ label, refocused: before.frontmostPid });
      await call("macos_activate_app", { app: String(frontPid) });
      before = await until(
        () => call("macos_permissions"),
        (v) => v.frontmostPid === frontPid,
        "front fixture is frontmost again",
      );
    }
    // Window Server's own windows (the menu bar backdrop) follow Space transitions; not an app's.
    // Tiny windows (a browser's link status bubble, tooltips) come and go with the user's own
    // pointer; they are not windows the user arranged.
    const appWindow = (w: {
      pid: number;
      owner?: string;
      bounds?: { Width: number; Height: number };
    }) =>
      !ownPids().has(w.pid) &&
      w.owner !== "Window Server" &&
      (w.bounds?.Height ?? 100) > 40 &&
      (w.bounds?.Width ?? 100) > 60;
    const others = snapshot().windows.filter(appWindow);
    const started = Date.now();
    const result = await body();
    const after = await call("macos_permissions");
    const elapsed = (Date.now() - started) / 1000;
    // Foreground mode owns the front; in the background the user may switch apps themselves
    // (assertUserFocusKept below fails only when a test app took the focus).
    // Entering full screen switches to the new Space, and macOS then makes the target frontmost.
    if (options.targetActivates)
      check(
        `${label}: the target became frontmost on its new Space`,
        after.frontmostPid === fixturePid,
        { before: before.frontmostPid, after: after.frontmostPid },
      );
    else {
      check(
        `${label}: ${foreground ? "front fixture stays frontmost" : "no fixture became frontmost"}`,
        options.spaceSwitch
          ? [frontPid, fixturePid].includes(Number(after.frontmostPid))
          : foreground
            ? after.frontmostPid === frontPid
            : ![fixturePid, placementPid].includes(Number(after.frontmostPid)),
        {
          before: before.frontmostPid,
          after: after.frontmostPid,
        },
      );
      if (!options.spaceSwitch)
        check(
          `${label}: target app never activated`,
          (await fixtureState()).active === false,
        );
    }
    if (!options.spaceSwitch)
      try {
        const kept = assertUserFocusKept(focusBefore, label);
        if (kept.userSwitched) records.push({ label, userSwitchedApps: kept });
      } catch (error) {
        check(`${label}: user focus kept`, false, String(error));
      }
    if (options.spaces !== false && !options.spaceSwitch)
      check(
        `${label}: no display switched Spaces`,
        (await currentSpaces()) === spacesBefore,
        { before: spacesBefore },
      );
    if (Number(after.secondsSinceUserPointerMove) < elapsed + 0.5)
      records.push({
        label,
        pointer: "concurrent physical pointer movement observed; not asserted",
      });
    else
      check(
        `${label}: hardware pointer unchanged`,
        JSON.stringify(after.hardwarePointer) ===
          JSON.stringify(before.hardwarePointer),
        { before: before.hardwarePointer, after: after.hardwarePointer },
      );
    // A Space transition (full screen) slides the departing Space's windows while it animates;
    // CGWindowList reports those transient positions. Compare once the window server is still.
    const othersNow = () => snapshot().windows.filter(appWindow);
    let latest = othersNow();
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(150);
      const next = othersNow();
      const stable = JSON.stringify(next) === JSON.stringify(latest);
      latest = next;
      if (stable) break;
    }
    const now = new Map(latest.map((w) => [w.windowId, w]));
    const changed = others.filter((w) => {
      const later = now.get(w.windowId);
      return later && !near(cgRect(later.bounds), cgRect(w.bounds), 0);
    });
    if (changed.length)
      otherChanges.push({
        label,
        changed: changed.map((w) => ({
          ...w,
          after: now.get(w.windowId)?.bounds,
        })),
      });
    check(
      `${label}: no other app window changed frame`,
      changed.length === 0,
      changed,
    );
    return result;
  }
  type Mutation = {
    status: string;
    matched: boolean;
    settled: boolean;
    after: WindowJSON;
    before: WindowJSON;
    onTargetDisplay?: boolean;
    frontmost: { changed: boolean };
    appWindowOrder?: number[];
    closed?: boolean;
  };
  const windowOp = async (args: Record<string, unknown>, error?: string) =>
    (await call(
      "macos_window",
      { app, ...args },
      error,
    )) as unknown as Mutation;

  const main = byTitle(initial, "Topology Main");
  const original = main.frame;
  // Move and resize.
  let result = await guarded("set position", () =>
    windowOp({
      operation: "set_frame",
      windowId: main.windowNumber,
      x: original.x + 40,
      y: original.y + 30,
    }),
  );
  let fixture = await until(
    fixtureState,
    (s) =>
      near(byTitle(s, "Topology Main").frame, {
        ...original,
        x: original.x + 40,
        y: original.y + 30,
      }),
    "fixture reports the moved frame",
  );
  check(
    "set position read back",
    result.matched &&
      result.settled &&
      near(result.after.frame as Rect, byTitle(fixture, "Topology Main").frame),
    result,
  );
  result = await guarded("set size", () =>
    windowOp({
      operation: "set_frame",
      windowId: main.windowNumber,
      width: 520,
      height: 340,
    }),
  );
  fixture = await until(
    fixtureState,
    (s) => byTitle(s, "Topology Main").frame.width === 520,
    "fixture reports the new size",
  );
  check(
    "set size read back",
    result.matched &&
      near(result.after.frame as Rect, byTitle(fixture, "Topology Main").frame),
    result,
  );
  // Size constraints are reported, not retried.
  const constrained = byTitle(initial, "Constrained");
  result = await guarded("resize below minimum", () =>
    windowOp({
      operation: "set_frame",
      windowId: constrained.windowNumber,
      width: 200,
      height: 150,
    }),
  );
  check(
    "app minimum size is reported as a mismatch",
    !result.matched &&
      (result.after.frame as Rect).width >= 400 &&
      (result.after.frame as Rect).height >= 300 &&
      near(
        result.after.frame as Rect,
        byTitle(await fixtureState(), "Constrained").frame,
      ),
    result,
  );
  result = await guarded("resize above maximum", () =>
    windowOp({
      operation: "set_frame",
      windowId: constrained.windowNumber,
      width: 1200,
      height: 900,
    }),
  );
  check(
    "app maximum size is reported as a mismatch",
    !result.matched &&
      (result.after.frame as Rect).width <= 700 &&
      (result.after.frame as Rect).height <= 500,
    result,
  );
  const fixed = byTitle(initial, "Fixed");
  await guarded("non-resizable refusal", () =>
    windowOp(
      { operation: "set_frame", windowId: fixed.windowNumber, width: 600 },
      "window_not_resizable",
    ),
  );
  check(
    "refused resize changed nothing",
    near(byTitle(await fixtureState(), "Fixed").frame, fixed.frame),
  );
  result = await guarded("move non-resizable window", () =>
    windowOp({
      operation: "set_frame",
      windowId: fixed.windowNumber,
      x: fixed.frame.x + 25,
    }),
  );
  check("non-resizable window still moves", result.matched, result);
  const farRight =
    Math.max(...displays.map((d) => d.bounds.x + d.bounds.width)) + 400;
  await guarded("off-screen refusal", () =>
    windowOp(
      { operation: "set_frame", windowId: fixed.windowNumber, x: farRight },
      "frame_offscreen",
    ),
  );
  await windowOp({ operation: "set_frame", x: 10 }, "window_required");
  const foreignWindow = layoutWindows.find((w) => w.pid !== fixturePid);
  assert.ok(foreignWindow, "another app's window for the ownership refusal");
  await windowOp(
    { operation: "get", windowId: foreignWindow.windowId },
    "window_not_found",
  );
  await windowOp(
    {
      operation: "move_to_display",
      windowId: main.windowNumber,
      displayId: 987654,
    },
    "display_not_found",
  );

  // Move to another display and back, keeping the relative position.
  const home = displays.find((d) => d.displayId === main.screen);
  const away = displays.find((d) => d.displayId !== main.screen);
  if (home && away) {
    result = await guarded("move to the other display", () =>
      windowOp({
        operation: "move_to_display",
        windowId: main.windowNumber,
        displayId: away.displayId,
      }),
    );
    fixture = await until(
      fixtureState,
      (s) => byTitle(s, "Topology Main").screen === away.displayId,
      "fixture reports the other display",
    );
    const moved = await call("macos_layout", { limit: 1000 });
    const movedRow = (moved.windows as typeof layoutWindows).find(
      (w) => w.windowId === main.windowNumber,
    );
    check(
      "window is on the other display",
      Boolean(
        result.onTargetDisplay &&
          result.matched &&
          movedRow?.displayId === away.displayId &&
          result.after.displayId === away.displayId,
      ),
      {
        result,
        movedRow,
        fixture: byTitle(fixture, "Topology Main"),
      },
    );
    // If the other display currently shows a full-screen Space, macOS puts the window on that
    // display's desktop Space, which is not shown; the result must say so.
    const awaySpace = (
      moved.spaces as {
        displays: {
          displayIds: number[];
          currentSpaceFullScreen: boolean;
          spaces: { spaceId: number; kind: string }[];
        }[];
      }
    ).displays.find((d) => d.displayIds.includes(away.displayId));
    const hidden = awaySpace?.currentSpaceFullScreen === true;
    check(
      "Space placement on the other display is reported",
      hidden
        ? (result as unknown as { hiddenSpace?: boolean }).hiddenSpace ===
            true &&
            movedRow?.onScreen === false &&
            (movedRow?.spaceIds ?? []).every((id) =>
              awaySpace?.spaces.some(
                (space) => space.spaceId === id && space.kind === "desktop",
              ),
            )
        : movedRow?.onScreen === true &&
            (result as unknown as { hiddenSpace?: boolean }).hiddenSpace ===
              false,
      { hidden, movedRow, awaySpace },
    );
    result = await guarded("move back", () =>
      windowOp({
        operation: "move_to_display",
        windowId: main.windowNumber,
        displayId: home.displayId,
      }),
    );
    check(
      "window is back on its display",
      Boolean(result.onTargetDisplay),
      result,
    );
    await guarded("restore exact frame", () =>
      windowOp({
        operation: "set_frame",
        windowId: main.windowNumber,
        ...original,
      }),
    );
    fixture = await until(
      fixtureState,
      (s) => near(byTitle(s, "Topology Main").frame, original),
      "fixture reports the original frame",
    );
    check(
      "round trip restores the frame",
      byTitle(fixture, "Topology Main").screen === home.displayId,
    );
  } else
    records.push({ skipped: "move_to_display: only one display attached" });

  // Smart placement: the user's focus display and the agent display.
  const placementLayout = await call("macos_layout", { limit: 1000 });
  const focusDisplay = placementLayout.userFocusDisplay as number | null;
  const agentDisplay = placementLayout.agentDisplay as number | null;
  const placementInfo = placementLayout.placement as {
    userFocusSource: string;
    reason: string;
  };
  const placementUser = placementLayout.user as typeof user;
  const expectedFocus =
    placementInfo.userFocusSource === "focused_window"
      ? placementUser.focusedWindow?.displayId
      : placementInfo.userFocusSource === "pointer"
        ? placementUser.pointerDisplayId
        : displays.find((d) => d.isMain)?.displayId;
  check(
    "user focus display follows the focused window, else the pointer",
    focusDisplay === expectedFocus &&
      (displays.length > 1
        ? agentDisplay !== null && agentDisplay !== focusDisplay
        : agentDisplay === null),
    { focusDisplay, agentDisplay, placementInfo, user: placementUser },
  );
  records.push({
    placementScenario: { focusDisplay, agentDisplay, placementInfo },
  });
  // An app the agent launches opens its windows on the agent display, never activated.
  const placementState = () => state(placementStatePath);
  const placementWindowsOn = (s: FixtureState, display: number | null) =>
    s.windows?.length > 0 &&
    s.windows.every((w) => display === null || w.screen === display);
  const started = await guarded(
    "start app with placement",
    async () => {
      const launch = await call("macos_start_app", { app: placementApp });
      placementPid = Number((launch.app as { pid: number }).pid);
      await until(
        placementState,
        (s) =>
          s.windows?.length === 3 &&
          (agentDisplay === null || placementWindowsOn(s, agentDisplay)),
        "placement fixture windows on the agent display",
        15000,
      );
      return launch;
    },
    { spaces: true },
  );
  const startPlacement = started.placement as {
    active: boolean;
    fresh: boolean;
    hiddenSpace?: boolean;
    decision?: { agentDisplay: number | null };
    reason?: string;
  };
  // A window-created wait right after macos_start_app counts the windows opened since the start.
  // These three opened before the wait, which used to wait out its whole timeout (fbb548ca).
  const createdSinceStart = await call("macos_wait", {
    app: placementApp,
    conditions: [{ kind: "window", event: "created" }],
    timeoutMs: 3000,
    observe: false,
  });
  const sinceStart = (
    createdSinceStart.conditions as { detail?: { since?: string } }[]
  )[0];
  check(
    "a window-created wait right after start_app counts windows opened since the start",
    createdSinceStart.matched === true &&
      sinceStart?.detail?.since === "start_app",
    createdSinceStart,
  );
  // Taken once: the next wait compares with the windows open when it starts.
  await call(
    "macos_wait",
    {
      app: placementApp,
      conditions: [{ kind: "window", event: "created" }],
      timeoutMs: 500,
      observe: false,
    },
    "wait_timeout",
  );
  // The agent display shows a full-screen Space: the windows go to its hidden desktop Space,
  // and every result says so.
  const agentShowsFullScreen =
    (
      placementLayout.displays as {
        displayId: number;
        currentSpaceFullScreen?: boolean;
      }[]
    ).find((d) => d.displayId === agentDisplay)?.currentSpaceFullScreen ===
    true;
  if (agentDisplay !== null) {
    const after = await call("macos_layout", { limit: 1000 });
    const placedIds = (await placementState()).windows.map(
      (w) => w.windowNumber,
    );
    const placedRows = (
      after.windows as { windowId: number; hiddenSpace?: boolean }[]
    ).filter((w) => placedIds.includes(w.windowId));
    const hiddenList = (after.placement as { hiddenSpaceWindows: number[] })
      .hiddenSpaceWindows;
    check(
      "hiddenSpace reported by start_app and macos_layout",
      startPlacement.hiddenSpace === agentShowsFullScreen &&
        placedRows.length === 3 &&
        placedRows.every(
          (w) =>
            w.hiddenSpace === agentShowsFullScreen &&
            hiddenList.includes(w.windowId) === agentShowsFullScreen,
        ),
      { startPlacement, placedRows, hiddenList, agentShowsFullScreen },
    );
  }
  check(
    "fresh launch places every window, including a late one",
    displays.length > 1
      ? startPlacement.active &&
          startPlacement.fresh &&
          startPlacement.decision?.agentDisplay === agentDisplay
      : !startPlacement.active && startPlacement.reason === "single_display",
    started,
  );
  check(
    "placed app was never activated",
    (await placementState()).active === false,
  );
  if (agentDisplay !== null && focusDisplay !== null) {
    const watch = (
      (
        (await call("macos_layout", { limit: 1 })).placement as {
          watches: {
            pid: number;
            events: { event: string; windowId: number }[];
          }[];
        }
      ).watches ?? []
    ).find((w) => w.pid === placementPid);
    records.push({ placementWatch: watch });
    check(
      "watcher handled all three windows",
      (watch?.events.filter((e) => ["moved", "kept"].includes(e.event))
        .length ?? 0) === 3,
      watch,
    );
    // An app that is already running keeps its existing windows where they are.
    const first = (await placementState()).windows[0];
    await guarded("user window moved back to the focus display", () =>
      call("macos_window", {
        app: String(placementPid),
        operation: "move_to_display",
        windowId: first.windowNumber,
        displayId: focusDisplay,
      }),
    );
    const again = await call("macos_start_app", { app: placementApp });
    const againPlacement = again.placement as {
      fresh: boolean;
      preexistingWindows: number;
    };
    check(
      "relaunching a running app keeps its existing windows",
      Number((again.app as { pid: number }).pid) === placementPid &&
        againPlacement.fresh === false &&
        againPlacement.preexistingWindows === 3,
      again,
    );
    await Bun.write(`${placementStatePath}.cmd`, "open");
    const opened = await until(
      placementState,
      (s) =>
        s.windows?.length === 4 &&
        s.windows[3].screen === agentDisplay &&
        s.windows[0].screen === focusDisplay,
      "only the new window moves to the agent display",
      15000,
    );
    await Bun.sleep(1500);
    check(
      "pre-existing window stayed on the focus display",
      (await placementState()).windows[0].screen === focusDisplay &&
        near(
          (await placementState()).windows[0].frame,
          opened.windows[0].frame,
        ),
    );
  } else
    skipped.push(
      "placement moves: only one display, windows stay where they open",
    );
  // The same policy on demand for a target window.
  if (agentDisplay !== null) {
    const homeFrame = byTitle(await fixtureState(), "Topology Main").frame;
    const toAgent = (await guarded("move to the agent display", () =>
      windowOp({
        operation: "move_to_agent_display",
        windowId: main.windowNumber,
      }),
    )) as Mutation & {
      targetDisplayId?: number;
      placement?: { agentDisplay: number };
    };
    check(
      "move_to_agent_display uses the agent display",
      toAgent.onTargetDisplay === true &&
        toAgent.targetDisplayId === toAgent.placement?.agentDisplay &&
        toAgent.targetDisplayId !== focusDisplay,
      toAgent,
    );
    await guarded("move back from the agent display", () =>
      windowOp({
        operation: "set_frame",
        windowId: main.windowNumber,
        ...homeFrame,
      }),
    );
    await until(
      fixtureState,
      (s) => near(byTitle(s, "Topology Main").frame, homeFrame),
      "frame restored after the agent display",
    );
  } else
    await windowOp(
      { operation: "move_to_agent_display", windowId: main.windowNumber },
      "no_agent_display",
    );

  // Minimize and restore one twin.
  result = await guarded("minimize", () =>
    windowOp({ operation: "minimize", windowId: twinB.windowNumber }),
  );
  fixture = await until(
    fixtureState,
    (s) => byTitle(s, "Twin B").minimized,
    "fixture minimized",
  );
  check(
    "minimize read back",
    result.matched &&
      result.after.minimized &&
      byTitle(fixture, "Twin A").minimized === false,
    result,
  );
  await windowOp(
    { operation: "set_frame", windowId: twinB.windowNumber, x: 100 },
    "window_minimized",
  );
  result = await guarded("unminimize", () =>
    windowOp({ operation: "unminimize", windowId: twinB.windowNumber }),
  );
  fixture = await until(
    fixtureState,
    (s) => !byTitle(s, "Twin B").minimized,
    "fixture restored",
  );
  check(
    "unminimize restores the frame",
    result.matched && near(byTitle(fixture, "Twin B").frame, twinB.frame),
    result,
  );

  // Raise within the app, without activating it.
  result = await guarded("raise", () =>
    windowOp({ operation: "raise", windowId: twinA.windowNumber }),
  );
  fixture = await fixtureState();
  const raised = result as Mutation & {
    becameMain?: boolean;
    frontWithinApp?: boolean;
  };
  // The fixture's own window list is the ground truth for the reported order.
  const fixtureFront = fixture.windows
    .filter((w) => w.order >= 0)
    .sort((a, b) => a.order - b.order)[0];
  check(
    "raise makes the window the app's main window and reports the real order",
    raised.becameMain === true &&
      result.after.windowId === twinA.windowNumber &&
      raised.frontWithinApp ===
        (result.appWindowOrder?.[0] === twinA.windowNumber) &&
      raised.frontWithinApp ===
        (fixtureFront?.windowNumber === twinA.windowNumber) &&
      result.matched === raised.frontWithinApp &&
      !fixture.active,
    { result, fixtureFront },
  );
  records.push({
    raise: raised.frontWithinApp
      ? "on-screen order changed"
      : "background app: main window changed, on-screen order unchanged",
  });

  // Full screen in and out: creates and switches to a new Space on the user's display.
  if (foreground) {
    const mainBeforeFull = byTitle(await fixtureState(), "Topology Main").frame;
    result = await guarded(
      "enter full screen",
      () =>
        windowOp({
          operation: "enter_full_screen",
          windowId: main.windowNumber,
          allowSpaceSwitch: true,
        }),
      { targetActivates: true, spaceSwitch: true },
    );
    fixture = await until(
      fixtureState,
      (s) => byTitle(s, "Topology Main").fullScreen,
      "fixture full screen",
      10000,
    );
    check(
      "full screen entered",
      result.matched && result.after.fullScreen,
      result,
    );
    await windowOp(
      { operation: "set_frame", windowId: main.windowNumber, x: 10 },
      "window_full_screen",
    );
    result = await guarded(
      "exit full screen",
      () =>
        windowOp({
          operation: "exit_full_screen",
          windowId: main.windowNumber,
          allowSpaceSwitch: true,
        }),
      { spaceSwitch: true },
    );
    fixture = await until(
      fixtureState,
      (s) => !byTitle(s, "Topology Main").fullScreen,
      "fixture windowed",
      10000,
    );
    fixture = await until(
      fixtureState,
      (s) => near(byTitle(s, "Topology Main").frame, mainBeforeFull, 2),
      `frame restored after full screen (before: ${JSON.stringify(mainBeforeFull)})`,
      5000,
    );
    check(
      "full screen exited",
      result.matched && !result.after.fullScreen,
      result,
    );
  } else
    skipped.push(
      "enter/exit full screen: switches the display to a new Space; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    );
  // Without explicit consent full screen is refused before anything changes.
  await guarded("full screen without consent", () =>
    windowOp(
      { operation: "enter_full_screen", windowId: main.windowNumber },
      "space_switch_not_allowed",
    ),
  );
  check(
    "refused full screen changed nothing",
    !byTitle(await fixtureState(), "Topology Main").fullScreen,
  );
  await guarded("full screen unsupported", () =>
    windowOp(
      { operation: "enter_full_screen", windowId: fixed.windowNumber },
      "full_screen_unsupported",
    ),
  );

  // Close through the AX close button only.
  const closable = byTitle(initial, "Closable");
  result = await guarded("close", () =>
    windowOp({ operation: "close", windowId: closable.windowNumber }),
  );
  fixture = await until(
    fixtureState,
    (s) => s.closed.includes("Closable"),
    "fixture closed the window",
  );
  check("close read back", result.closed === true, result);

  // R5 in the observation path. Observation starts the capture indicator (ScreenCaptureKit),
  // which can raise macOS's periodic capture consent alert, so it runs after the focus checks.
  const observed = await call("macos_observe", { app });
  const observedWindows = observed.windows as {
    windowId: number;
    match: string;
  }[];
  check(
    "observation lists each twin once by exact ID",
    [twinA, twinB].every(
      (twin) =>
        observedWindows.filter(
          (w) => w.windowId === twin.windowNumber && w.match === "window_id",
        ).length === 1,
    ),
    observedWindows,
  );
  // The cua bindings expose the same data.
  const js = await client.callTool({
    name: "js",
    arguments: {
      code: `const t = await cua.getApp(${JSON.stringify(app)}); const ws = await t.getWindows({emit:false}); const l = await cua.getLayout({emit:false}); nodeRepl.write(JSON.stringify({ws: ws.map(w => [w.windowId, w.title]), displays: l.displays.length}))`,
    },
  });
  const jsText = (js.content as { type: string; text?: string }[])
    .map((item) => item.text ?? "")
    .join("\n");
  records.push({ name: "js", output: jsText.slice(-2000) });
  const jsResult = JSON.parse(
    jsText.slice(jsText.lastIndexOf('{"ws"'), jsText.lastIndexOf("}") + 1),
  ) as { ws: [number, string][]; displays: number };
  check(
    "cua getWindows/getLayout",
    jsResult.displays === displays.length &&
      [twinA, twinB].every((twin) =>
        jsResult.ws.some(
          ([id, title]) => id === twin.windowNumber && title === twin.title,
        ),
      ),
    jsResult,
  );

  // Operator Pause, then per-app Stop, through the isolated worker's real status menu. An open
  // status menu takes keyboard focus from the user.
  if (foreground) {
    const pause = JSON.parse(
      execFileSync(
        menuHelper,
        ["menu", String(workerPid), "Pause computer use"],
        { encoding: "utf8" },
      ),
    );
    check("operator paused from the status menu", pause.ok === true, pause);
    // The menu press returns before the worker's main thread applies it.
    await until(
      () => control.request("feedback"),
      (row) => row.paused === true,
      "worker paused",
      3000,
    );
    const beforePause = byTitle(await fixtureState(), "Fixed").frame;
    await windowOp(
      {
        operation: "set_frame",
        windowId: fixed.windowNumber,
        x: beforePause.x + 30,
      },
      "operator_paused",
    );
    await call("macos_layout", {}, "operator_paused");
    const resume = JSON.parse(
      execFileSync(
        menuHelper,
        ["menu", String(workerPid), "Resume computer use"],
        { encoding: "utf8" },
      ),
    );
    check("operator resumed", resume.ok === true, resume);
    check(
      "paused window operation changed nothing",
      near(byTitle(await fixtureState(), "Fixed").frame, beforePause),
    );
    const feedback = await control.request("feedback");
    const target = (
      feedback.targets as { name: string; pids?: number[] }[]
    ).find((row) => row.name === "macOS Computer Use Topology Fixture");
    check(
      "fixture appears in the status menu",
      Boolean(target),
      feedback.targets,
    );
    const stop = JSON.parse(
      execFileSync(
        menuHelper,
        [
          "menu",
          String(workerPid),
          "macOS Computer Use Topology Fixture",
          "Stop using macOS Computer Use Topology Fixture",
        ],
        { encoding: "utf8" },
      ),
    );
    check("operator stopped the fixture app", stop.ok === true, stop);
    await until(
      () => control.request("feedback"),
      (row) =>
        !(row.targets as { name: string }[]).some(
          (entry) => entry.name === "macOS Computer Use Topology Fixture",
        ),
      "fixture left the status menu",
      3000,
    );
    await windowOp(
      {
        operation: "set_frame",
        windowId: fixed.windowNumber,
        x: beforePause.x + 30,
      },
      "app_stopped_by_user",
    );
    check(
      "stopped window operation changed nothing",
      near(byTitle(await fixtureState(), "Fixed").frame, beforePause),
    );
  } else
    skipped.push(
      "operator Pause and per-app Stop through the status menu: takes keyboard focus; set MACOS_COMPUTER_USE_E2E_FOREGROUND=1",
    );

  check(
    "no other app window changed during the run",
    otherChanges.length === 0,
    otherChanges,
  );
  outcome = "passed";
} catch (error) {
  failure =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(failure);
  if (outcome !== "blocked") outcome = "failed";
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
