// Agent Desk E2E: one virtual display create/destroy cycle per run against an isolated worker.
// Normal: bun e2e/agent-desk.ts        Crash recovery: bun e2e/agent-desk.ts crash
// Focus guard only, no virtual display: bun e2e/agent-desk.ts guard
// Run under the shared suite lock; it attaches a display (screens may blink once).
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  foregroundSkipReason,
  foregroundTests,
  frontmostApp,
} from "./focus-guard.js";
import { socketPath } from "./socket-dir.js";
import { stageTestWorker } from "./test-worker.js";

const mode = process.argv.includes("crash")
  ? "crash"
  : process.argv.includes("guard")
    ? "guard"
    : "normal";
const root = resolve(import.meta.dir, "..");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const dir = resolve(
  root,
  `artifacts/agent-desk-${mode === "normal" ? "" : `${mode}-`}${stamp}`,
);
await mkdir(dir, { recursive: true });
const socket = socketPath();
// The stable staged copy keeps the one Screen Recording approval (keyed by executable path).
const workerApp = await stageTestWorker(root);
const fixtureDir = resolve(root, "build/agent-desk-fixture");
const binary = resolve(fixtureDir, "agent-desk-fixture");
const fixtures = {
  windows: {
    id: "dev.novnski.macos-computer-use.fixture.agent-desk",
    path: resolve(fixtureDir, "Agent Desk Fixture.app"),
  },
  activator: {
    id: "dev.novnski.macos-computer-use.fixture.agent-desk.activator",
    path: resolve(fixtureDir, "Agent Desk Activator.app"),
  },
};
const statePath = (id: string) => resolve(fixtureDir, `${id}.state.json`);
const VENDOR = 0x1d5e;
const PRODUCT = 0xa6d5;
const CURSOR_LAYER = 2147483630;

type Rect = { x: number; y: number; width: number; height: number };
type ProbeWindow = {
  id: number;
  pid: number;
  owner: string;
  layer: number;
  bounds: Rect;
};
type Probe = {
  displays: {
    id: number;
    bounds: Rect;
    vendor: number;
    model: number;
    main: boolean;
  }[];
  windows: ProbeWindow[];
  pointer: { x: number; y: number };
  frontmost: { pid: number; bundleId: string; name: string };
  /** Owner of the frontmost normal window on screen: the window server's front app. */
  frontWindowOwner: number;
};
type FixtureWindow = {
  number: number;
  title: string;
  frame: Rect;
  screen: number;
  occlusionVisible: boolean;
};
type FixtureState = {
  pid: number;
  /** NSApp.isActive: the window server made this app the active one. */
  active: boolean;
  activations: number[];
  activationAttempts: { method: string; at: number }[];
  clicks: number;
  resignations: number[];
  windows: FixtureWindow[];
  timeline: (FixtureWindow & { t: number })[];
  created: { number: number; t: number; frame: Rect }[];
  commands: unknown[];
};
type Check = { name: string; status: string; detail?: unknown };
const checks: Check[] = [];
const steps: unknown[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks.push({ name, status: ok ? "pass" : "fail", detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
  return ok;
};
const note = (name: string, status: string, detail?: unknown) => {
  checks.push({ name, status, detail });
  console.log(`${status.toUpperCase()} ${name}`);
};

// Fixture apps: one binary in two bundles, plus its read-only probe mode.
await mkdir(fixtureDir, { recursive: true });
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/AgentDeskFixture.swift",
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
const probe = (): Probe =>
  JSON.parse(execFileSync(binary, ["--probe"], { encoding: "utf8" }));
const pngStats = (file: string, rgb: number[]) =>
  JSON.parse(
    execFileSync(binary, ["--png-stats", file, ...rgb.map(String)], {
      encoding: "utf8",
    }),
  ) as { width: number; height: number; fractionNear: number; mean: number[] };
async function fixtureState(id: string): Promise<FixtureState | undefined> {
  try {
    return JSON.parse(await readFile(statePath(id), "utf8"));
  } catch {
    return undefined;
  }
}
const command = (id: string, text: string) =>
  writeFile(`${statePath(id)}.cmd`, text);
async function eventually<T>(
  read: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeout = 8000,
): Promise<{ value: T; ok: boolean; ms: number }> {
  const started = Date.now();
  let value = await read();
  while (!predicate(value) && Date.now() - started < timeout) {
    await sleep(100);
    value = await read();
  }
  return { value, ok: predicate(value), ms: Date.now() - started };
}
const nowhere: Rect = { x: -1e9, y: -1e9, width: 0, height: 0 };
const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const inside = (r: Rect, area: Rect) => {
  const c = center(r);
  return (
    c.x >= area.x &&
    c.x < area.x + area.width &&
    c.y >= area.y &&
    c.y < area.y + area.height
  );
};
const same = (a?: Rect, b?: Rect, tolerance = 1) =>
  !!a &&
  !!b &&
  Math.abs(a.x - b.x) <= tolerance &&
  Math.abs(a.y - b.y) <= tolerance &&
  Math.abs(a.width - b.width) <= tolerance &&
  Math.abs(a.height - b.height) <= tolerance;
/**
 * Windows present in both snapshots whose bounds changed (cursor sprites excluded), except a
 * window that kept its origin and changed width and height by under 2 %: the VM's own Terminal
 * snaps its width to whole columns (about 1 %) when the display list changes, which failed this
 * check once in gate-a5787ea. Those are returned by `resizedInPlace` and noted.
 */
function moved(before: Probe, after: Probe, excludePids: Set<number>) {
  return changed(before, after, excludePids).filter((w) => !nudged(w));
}
function resizedInPlace(before: Probe, after: Probe, excludePids: Set<number>) {
  return changed(before, after, excludePids).filter(nudged);
}
function nudged(w: { before: Rect; after: Rect }) {
  const under = (a: number, b: number) => Math.abs(b - a) < 0.02 * a;
  return (
    w.before.x === w.after.x &&
    w.before.y === w.after.y &&
    under(w.before.width, w.after.width) &&
    under(w.before.height, w.after.height)
  );
}
function changed(before: Probe, after: Probe, excludePids: Set<number>) {
  const later = new Map(after.windows.map((w) => [w.id, w]));
  return before.windows
    .filter(
      (w) =>
        !excludePids.has(w.pid) &&
        !(w.owner === "Window Server" && w.layer >= CURSOR_LAYER) &&
        // Remote view services (ThemeWidgetControlViewService, CursorUIViewService) draw parts of
        // another app's UI; their frames follow the host's layout, not windows the user arranged.
        !w.owner.endsWith("ViewService") &&
        // A zero-size window had not been laid out yet (an alert appearing), not moved.
        w.bounds.width > 0 &&
        w.bounds.height > 0,
    )
    .flatMap((w) => {
      const next = later.get(w.id);
      return next && !same(w.bounds, next.bounds, 0)
        ? [
            {
              id: w.id,
              owner: w.owner,
              layer: w.layer,
              before: w.bounds,
              after: next.bounds,
            },
          ]
        : [];
    });
}
/** The Screen Recording re-confirmation and similar alerts can take focus during a run. */
const systemAlert = (front: { bundleId: string }) =>
  [
    "com.apple.UserNotificationCenter",
    "com.apple.CoreServicesUIAgent",
  ].includes(front.bundleId);
const deskDisplays = (snapshot: Probe) =>
  snapshot.displays.filter((d) => d.vendor === VENDOR && d.model === PRODUCT);
/** Look windows up by the number the fixture itself reports (apps own other layer-0 windows too). */
const windowById = (snapshot: Probe, id: number) =>
  snapshot.windows.find((w) => w.id === id);

const env = Object.fromEntries(
  Object.entries({
    ...process.env,
    MACOS_COMPUTER_USE_SOCKET_PATH: socket,
    MACOS_COMPUTER_USE_APP_PATH: workerApp,
  }).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && entry[0] !== "MACOS_COMPUTER_USE_WORKER_MODE",
  ),
);
const client = new Client({ name: "agent-desk-e2e", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [resolve(root, "dist/server.js")],
    env,
    stderr: "pipe",
  }),
);
type Result = {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string };
};
async function call(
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
const desk = (action: string, extra: Record<string, unknown> = {}) =>
  call("macos_agent_desk", { action, ...extra });
type DeskEvent = { type: string; pid?: number } & Record<string, unknown>;
const events: DeskEvent[] = [];
const collect = (result: Result) => {
  const list = [
    ...((result.data.agentDeskEvents as DeskEvent[] | undefined) ?? []),
    ...((result.data.focusGuardEvents as DeskEvent[] | undefined) ?? []),
  ];
  events.push(...list);
  return list;
};

type GuardStatus = {
  active: boolean;
  sessions: number;
  targets: {
    bundleId: string;
    pids: number[];
    inFlight: boolean;
    agentCausal: boolean;
  }[];
  previousApp?: { pid: number; bundleId: string };
  counts: Record<string, number>;
};
const guardStatus = async () =>
  (await call("macos_feedback")).data.focusGuard as GuardStatus;
const causal = (status: GuardStatus, id: string) =>
  status.targets.find((t) => t.bundleId === id)?.agentCausal;
/** Presses a fixture button through AXPress in the background (an agent input action). */
async function pressButton(app: string, title: string) {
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
async function guardMode() {
  const idle = await guardStatus();
  check(
    "focus guard is idle before any agent session",
    idle.active === false && idle.sessions === 0,
    idle,
  );
  for (const fixture of [fixtures.windows, fixtures.activator])
    execFileSync("/usr/bin/open", ["-g", "-n", fixture.path]);
  const states = await Promise.all(
    [fixtures.windows, fixtures.activator].map((fixture) =>
      eventually(
        () => fixtureState(fixture.id),
        (s) => (s?.windows.length ?? 0) >= 1,
      ),
    ),
  );
  for (const state of states) if (state.value) fixturePids.add(state.value.pid);
  const aPid = states[1].value?.pid ?? 0;
  const userFront = frontmostApp();
  for (const fixture of [fixtures.windows, fixtures.activator])
    await eventually(
      () => call("macos_observe", { app: fixture.id, limit: 50 }),
      (r) => r.ok,
    );
  const on = await guardStatus();
  check(
    "focus guard is on for every agent target, with no opt-in",
    on.active &&
      [fixtures.windows.id, fixtures.activator.id].every((id) =>
        on.targets.some((t) => t.bundleId === id),
      ),
    on,
  );
  check(
    "focus guard will restore the user's frontmost app",
    on.previousApp?.pid === userFront.pid,
    { previousApp: on.previousApp, userFront },
  );
  check(
    "observing alone opens no agent-causal window",
    causal(on, fixtures.windows.id) === false &&
      causal(on, fixtures.activator.id) === false,
    on.targets,
  );
  const pressed = await pressButton(fixtures.windows.id, "Count");
  const pressedAt = Date.now();
  const afterPress = await guardStatus();
  const counted = await eventually(
    () => fixtureState(fixtures.windows.id),
    (s) => (s?.clicks ?? 0) === 1,
  );
  check(
    "a background AX action opens the causal window for its target only",
    pressed.ok &&
      counted.ok &&
      causal(afterPress, fixtures.windows.id) === true &&
      causal(afterPress, fixtures.activator.id) === false,
    afterPress.targets,
  );
  check(
    "background observation and AX action kept the user's app in front",
    frontmostApp().pid === userFront.pid,
  );
  // The guard's own status says when the window closed (it reads no app, so it opens none).
  const closing = await eventually(
    guardStatus,
    (status) => causal(status, fixtures.windows.id) === false,
    6000,
  );
  const closedAfterMs = Date.now() - pressedAt;
  check(
    "the causal window closes 3 seconds after the action",
    closing.ok && closedAfterMs >= 2500 && closedAfterMs <= 4000,
    { closedAfterMs, targets: closing.value.targets },
  );
  collect(await desk("status"));
  check(
    "no focus guard event without an activation",
    !events.some((e) =>
      ["target_self_activated", "space_switch_reverted"].includes(e.type),
    ),
    events,
  );
  check(
    "guard mode created no virtual display",
    deskDisplays(probe()).length === 0,
  );
  if (!foreground) {
    for (const name of [
      "self-activation right after an agent action is reverted",
      "activation outside the causal window is left to the user",
      "agent-requested activation is not reverted",
    ])
      note(name, "skip", foregroundSkipReason);
  } else {
    // The agent presses "Activate Later"; the app then takes focus by itself.
    await pressButton(fixtures.activator.id, "Activate Later");
    const activated = await eventually(
      () => fixtureState(fixtures.activator.id),
      (s) => (s?.activations.length ?? 0) >= 1,
      6000,
    );
    if (!activated.ok)
      note(
        "self-activation right after an agent action is reverted",
        "capability-unavailable",
        activated.value?.activationAttempts,
      );
    else {
      const back = await eventually(
        frontmostApp,
        (f) => f.pid === userFront.pid,
        4000,
      );
      const reported = await eventually(
        async () => {
          collect(await desk("status"));
          return events;
        },
        (list) =>
          list.some(
            (e) => e.type === "target_self_activated" && e.pid === aPid,
          ),
        3000,
      );
      const event = reported.value.find(
        (e) => e.type === "target_self_activated" && e.pid === aPid,
      );
      check(
        "self-activation right after an agent action is reverted",
        back.ok && event?.restored === true,
        { event, attempts: activated.value?.activationAttempts },
      );
    }
    // No agent action for longer than the causal window: like a keyboard-only or launcher
    // switch by the user, the activation must stay. The guard's status says when it closed.
    await eventually(
      guardStatus,
      (status) => causal(status, fixtures.activator.id) === false,
      6000,
    );
    const before = (await fixtureState(fixtures.activator.id))?.activations
      .length;
    await command(fixtures.activator.id, "activate 0");
    const userLike = await eventually(
      () => fixtureState(fixtures.activator.id),
      (s) => (s?.activations.length ?? 0) > (before ?? 0),
      6000,
    );
    if (!userLike.ok)
      note(
        "activation outside the causal window is left to the user",
        "capability-unavailable",
        userLike.value?.activationAttempts,
      );
    else {
      await sleep(1200);
      const reported = await eventually(
        async () => {
          collect(await desk("status"));
          return events;
        },
        (list) =>
          list.some(
            (e) =>
              e.type === "target_activated_by_user" &&
              e.reason === "no_agent_action_in_window",
          ),
        3000,
      );
      check(
        "activation outside the causal window is left to the user",
        frontmostApp().pid === aPid && reported.ok,
        { now: frontmostApp() },
      );
    }
    // The lab's case (smoke-1 on 6f91869): the user's front app is a current app that has not
    // yielded activation (Safari there). The windows fixture, built with the current SDK, stands
    // in for it, brought to the front the way a user does (open -a, LaunchServices).
    execFileSync("open", ["-a", fixtures.windows.path]);
    const userLikeFront = await eventually(
      () => fixtureState(fixtures.windows.id),
      (state) => state?.active === true,
      3000,
    );
    check(
      "the user-like front app became active through open -a",
      userLikeFront.ok,
      { ms: userLikeFront.ms, now: frontmostApp() },
    );
    const explicit = await call("macos_activate_app", {
      app: fixtures.activator.id,
    });
    // The result confirms the app is in front once it stayed there (round 3 answered
    // "dispatched" with isFrontmost false; docs/features/tool-loop.md, section 12c).
    const activatedApp = explicit.data.app as
      | { isFrontmost?: boolean; pid?: number }
      | undefined;
    // Active for the window server too, which System Events, graders and keys follow: the
    // activator itself reports NSApp.isActive. lsappinfo (frontmostApp) already named an app whose
    // activation from the background worker left the keys with the previous app (smoke-1 on
    // 6f91869, 1d90419a; FrontApp.swift).
    const activeState = await eventually(
      () => fixtureState(fixtures.activator.id),
      (state) => state?.active === true,
      1500,
    );
    check(
      "macos_activate_app confirms the app is in front",
      explicit.ok &&
        explicit.data.status === "frontmost" &&
        activatedApp?.isFrontmost === true &&
        frontmostApp().pid === aPid &&
        activeState.ok &&
        typeof (explicit.data.activation as { method?: string } | undefined)
          ?.method === "string",
      {
        result: explicit.data,
        now: frontmostApp(),
        activatorActive: activeState.value?.active,
        userLikeFrontActive: (await fixtureState(fixtures.windows.id))?.active,
        frontWindowOwner: probe().frontWindowOwner,
      },
    );
    const front = await eventually(frontmostApp, (f) => f.pid === aPid, 3000);
    await sleep(1200);
    check(
      "agent-requested activation is not reverted",
      front.ok && frontmostApp().pid === aPid,
      { now: frontmostApp() },
    );

    if (userFront.bundleId)
      await call("macos_activate_app", { app: userFront.bundleId });
  }
  note(
    "Space switch revert",
    "skip",
    "not automated: needs a full-screen Space owned by a user stand-in app",
  );
  await call("turn_ended");
  const off = await guardStatus();
  check(
    "focus guard turns off when the session ends",
    off.active === false && off.sessions === 0,
    off,
  );
}

let outcome = "failed";
let failure: string | undefined;
let workerPid = 0;
const fixturePids = new Set<number>();
let restoreApp: string | undefined;
// Steps that take focus from the user's app run only on request; otherwise they are skipped.
const foreground = foregroundTests;
const suiteFront = frontmostApp();
try {
  const permissions = await call("macos_permissions");
  workerPid = Number(permissions.data.pid);
  if (permissions.data.accessibility !== true) {
    outcome = "blocked";
    throw new Error(
      "Accessibility permission missing for the isolated worker; UI verification blocked",
    );
  }
  const screenRecording = permissions.data.screenRecording === true;
  if (mode === "guard") await guardMode();
  else {
    const before = await desk("status");
    collect(before);
    const capability = before.data.capability as {
      available: boolean;
      classes: Record<string, boolean>;
      missingSelectors: string[];
    };
    note("capability reported", "info", capability);
    check(
      "no Agent Desk before enable",
      before.data.enabled === false &&
        (before.data.virtualDisplaysOnline as number[]).length === 0 &&
        deskDisplays(probe()).length === 0,
    );

    // The user's frontmost app is what the guard must restore.
    const startFront = probe().frontmost;
    restoreApp = startFront.bundleId || undefined;
    // Background launch: never activates the fixture.
    execFileSync("/usr/bin/open", ["-g", "-n", fixtures.windows.path]);
    const firstState = await eventually(
      () => fixtureState(fixtures.windows.id),
      (s) => (s?.windows.length ?? 0) >= 1,
    );
    if (!firstState.value) throw new Error("window fixture never started");
    const wPid = firstState.value.pid;
    const wNumber = firstState.value.windows[0].number;
    fixturePids.add(wPid);
    await eventually(
      () => call("macos_observe", { app: fixtures.windows.id, limit: 50 }),
      (r) => r.ok,
    );
    const baseline = probe();
    const originalFrame = windowById(baseline, wNumber)?.bounds;
    steps.push({ baseline: { displays: baseline.displays, originalFrame } });

    const enabled = await desk("enable");
    collect(enabled);
    if (!enabled.ok) {
      note("Agent Desk creation", "capability-unavailable", enabled.error);
      outcome = "capability_unavailable";
      throw new Error(`enable failed: ${enabled.error?.code}`);
    }
    const display = enabled.data.display as {
      displayId: number;
      bounds: Rect;
      scale: number;
      inScreenList: boolean;
      pixelWidth: number;
    };
    const placement = enabled.data.placement as {
      contact: { kind: string };
      sckListsDisplay: boolean | null;
      sckError?: string;
      userDisplaysMoved: unknown[];
    };
    const deskBounds = display.bounds;
    const attached = probe();
    check(
      "desk is listed by CGGetOnlineDisplayList",
      attached.displays.some((d) => d.id === display.displayId) &&
        deskDisplays(attached).length === 1,
      display,
    );
    check("desk is listed by NSScreen", display.inScreenList === true);
    check(
      "user displays did not move",
      placement.userDisplaysMoved.length === 0 &&
        baseline.displays.every((d) =>
          same(
            d.bounds,
            attached.displays.find((a) => a.id === d.id)?.bounds,
            0,
          ),
        ),
      placement,
    );
    const attachMoves = moved(baseline, attached, fixturePids);
    const attachResized = resizedInPlace(baseline, attached, fixturePids);
    if (attachResized.length)
      note(
        "windows resized in place by under 2 % when the desk attached",
        "warn",
        attachResized,
      );
    check(
      "no user window moved when the desk attached",
      attachMoves.filter((w) => w.layer === 0).length === 0,
      attachMoves,
    );
    if (attachMoves.some((w) => w.layer !== 0))
      note(
        "overlay windows (layer > 0) repositioned by their own apps on attach",
        "warn",
        attachMoves.filter((w) => w.layer !== 0),
      );
    check(
      "desk touches the user's displays only at a corner",
      placement.contact.kind === "corner",
      placement.contact,
    );
    if (placement.sckListsDisplay === null)
      note(
        "ScreenCaptureKit lists the desk",
        placement.sckError ? "blocked" : "skip",
        placement.sckError ?? "no Screen Recording grant",
      );
    else
      check(
        "ScreenCaptureKit lists the desk",
        placement.sckListsDisplay === true,
      );

    const movedResult = await desk("move", { app: fixtures.windows.id });
    collect(movedResult);
    check("move reports the window moved", movedResult.ok, movedResult);
    const onDesk = await eventually(
      () => fixtureState(fixtures.windows.id),
      (s) => s?.windows[0]?.screen === display.displayId,
    );
    const deskFrame = windowById(probe(), wNumber)?.bounds;
    check(
      "moved window is on the desk (CGWindowList and NSWindow.screen)",
      onDesk.ok && !!deskFrame && inside(deskFrame, deskBounds),
      { deskFrame, deskBounds },
    );
    // AppKit updates occlusionState asynchronously after the move.
    const visible = await eventually(
      () => fixtureState(fixtures.windows.id),
      (s) =>
        s?.windows[0]?.screen === display.displayId &&
        s?.windows[0]?.occlusionVisible === true,
      3000,
    );
    check("window on the desk reports a visible occlusion state", visible.ok, {
      msAfterLanding: visible.ms,
      onUserDisplayBeforeMove: firstState.value.windows[0].occlusionVisible
        ? "visible"
        : "occluded",
    });

    if (mode === "normal") {
      if (screenRecording) {
        const shot = await client.callTool({
          name: "macos_screenshot",
          // Full density: the check below compares pixels with the desk's backing scale.
          arguments: {
            app: fixtures.windows.id,
            maxLongEdge: 8192,
            maxPixels: 40000000,
          },
        });
        const image = (
          shot.content as { type: string; data?: string; mimeType?: string }[]
        ).find((part) => part.type === "image");
        const shotError = (
          shot.structuredContent as { error?: { code: string } } | undefined
        )?.error;
        if (shotError?.code === "screen_recording_consent_required")
          note(
            "ScreenCaptureKit captures the desk window with its content",
            "blocked",
            "macOS is waiting for the user's Screen Recording re-confirmation",
          );
        else if (image?.data) {
          const file = resolve(dir, "desk-window.png");
          await writeFile(file, Buffer.from(image.data, "base64"));
          const stats = pngStats(file, [26, 140, 77]);
          const scale = display.scale || 1;
          check(
            "ScreenCaptureKit captures the desk window with its content",
            !!deskFrame &&
              Math.abs(stats.width - deskFrame.width * scale) <= 2 &&
              stats.fractionNear > 0.4,
            { stats, deskFrame, scale },
          );
        } else
          check(
            "ScreenCaptureKit captures the desk window",
            false,
            shot.content,
          );
      } else note("ScreenCaptureKit window capture", "skip", "no permission");

      // Escape guard: a window the app opens later on the main display.
      await command(fixtures.windows.id, "window 700");
      const guarded = await eventually(
        () => fixtureState(fixtures.windows.id),
        (s) =>
          (s?.windows.length ?? 0) >= 2 &&
          s?.windows[1]?.screen === display.displayId,
      );
      const escaped = guarded.value?.windows[1];
      const escapeTimeline =
        guarded.value?.timeline.filter(
          (row) => row.number === escaped?.number,
        ) ?? [];
      // Where AppKit put the window, recorded by the fixture before anyone could move it.
      const appeared = guarded.value?.created.find(
        (row) => row.number === escaped?.number,
      );
      const landed = escapeTimeline.find(
        (row) => row.screen === display.displayId,
      );
      const visibleMs = appeared && landed ? landed.t - appeared.t : null;
      check(
        "new window is guarded onto the desk",
        guarded.ok &&
          !!escaped &&
          inside(
            probe().windows.find((w) => w.id === escaped.number)?.bounds ??
              escaped.frame,
            deskBounds,
          ),
        { escapeTimeline },
      );
      note("new window time on a user display (upper bound)", "info", {
        visibleMs,
        sampleIntervalMs: 50,
        firstSampleOnUserDisplay:
          escapeTimeline[0]?.screen !== display.displayId,
      });
      const afterGuard = await eventually(
        async () => {
          collect(await desk("status"));
          return events;
        },
        (list) => list.some((e) => e.type === "window_guarded"),
        3000,
      );
      check(
        "window_guarded event reported in a result",
        afterGuard.ok,
        events.filter((e) => e.type === "window_guarded"),
      );

      // start_app onAgentDesk: launch straight onto the desk.
      const frontBefore = probe().frontmost;
      const started = await call("macos_start_app", {
        app: fixtures.activator.path,
        onAgentDesk: true,
      });
      collect(started);
      check(
        "start_app onAgentDesk guards the app",
        started.ok &&
          (started.data.agentDesk as { guarded?: boolean })?.guarded === true,
        started.data.agentDesk,
      );
      const activatorOnDesk = await eventually(
        () => fixtureState(fixtures.activator.id),
        (s) => s?.windows[0]?.screen === display.displayId,
      );
      const aPid = activatorOnDesk.value?.pid ?? 0;
      const aNumber = activatorOnDesk.value?.windows[0]?.number ?? 0;
      fixturePids.add(aPid);
      const activatorOriginal = activatorOnDesk.value?.created.find(
        (row) => row.number === activatorOnDesk.value?.windows[0]?.number,
      );
      check(
        "launched app's window landed on the desk",
        activatorOnDesk.ok &&
          inside(windowById(probe(), aNumber)?.bounds ?? nowhere, deskBounds),
        { activatorOriginal },
      );
      const frontAfter = probe().frontmost;
      if (frontAfter.pid !== frontBefore.pid && systemAlert(frontAfter))
        note("launch onto the desk kept the user's app in front", "skip", {
          reason: "a system alert took focus",
          before: frontBefore,
          after: frontAfter,
        });
      else
        check(
          "launch onto the desk kept the user's app in front",
          frontAfter.pid === frontBefore.pid,
          { before: frontBefore, after: frontAfter },
        );

      // Self-activation guard: the fixture takes focus by design, so it is foreground-only.
      if (!foreground)
        note(
          "self-activation guard",
          "skip",
          "foreground-only step (the fixture steals focus); set MACOS_COMPUTER_USE_E2E_FOREGROUND=1 to run it",
        );
      else {
        const userFront = probe().frontmost;
        const fixtureFront = fixturePids.has(userFront.pid);
        await pressButton(fixtures.activator.id, "Activate Later");
        const activated = await eventually(
          () => fixtureState(fixtures.activator.id),
          (s) => (s?.activations.length ?? 0) >= 1,
          6000,
        );
        if (!activated.ok)
          note("self-activation guard", "capability-unavailable", {
            reason:
              "macOS ignored every self-activation request; nothing to revert",
            attempts: activated.value?.activationAttempts,
          });
        else {
          const back = await eventually(
            probe,
            (p) => p.frontmost.pid === userFront.pid,
            4000,
          );
          const aState = await fixtureState(fixtures.activator.id);
          const alertTookFocus = !back.ok && systemAlert(back.value.frontmost);
          (alertTookFocus
            ? (name: string, _ok: boolean, detail: unknown) =>
                note(name, "skip", {
                  reason: "a system alert took focus",
                  detail,
                })
            : check)(
            "self-activation reverted to the user's previous app",
            back.ok && !fixtureFront,
            {
              userFront,
              now: back.value.frontmost,
              attempts: aState?.activationAttempts,
              activatedAt: aState?.activations,
              activeForMs: aState?.resignations.length
                ? aState.resignations[aState.resignations.length - 1] -
                  aState.activations[0]
                : null,
            },
          );
          const reported = await eventually(
            async () => {
              collect(await desk("status"));
              return events;
            },
            (list) =>
              list.some(
                (e) => e.type === "target_self_activated" && e.pid === aPid,
              ),
            3000,
          );
          const event = reported.value.find(
            (e) => e.type === "target_self_activated",
          );
          check(
            "target_self_activated reported with the restored app",
            reported.ok &&
              event?.restored === true &&
              event?.restoredPid === userFront.pid,
            event,
          );
        }
      }

      const pointerNow = probe().pointer;
      const userMoved = await call("macos_permissions");
      const idle = Number(userMoved.data.secondsSinceUserPointerMove);
      if (
        pointerNow.x === baseline.pointer.x &&
        pointerNow.y === baseline.pointer.y
      )
        check("hardware pointer unchanged", true, pointerNow);
      else if (idle < 120)
        note("hardware pointer unchanged", "skip", {
          reason: "the user moved the pointer during the run",
          baseline: baseline.pointer,
          now: pointerNow,
          secondsSinceUserPointerMove: idle,
        });
      else
        check("hardware pointer unchanged", false, {
          baseline: baseline.pointer,
          now: pointerNow,
        });
      check(
        "pointer never reported on the desk",
        !events.some((e) => e.type === "pointer_on_agent_desk"),
      );

      const released = await desk("release", { app: fixtures.windows.id });
      collect(released);
      // CGWindowList can trail the app's own frame by a moment on a slow Mac.
      const afterRelease = (
        await eventually(
          async () => probe(),
          (p) =>
            same(windowById(p, wNumber)?.bounds, originalFrame) &&
            (!appeared ||
              same(
                p.windows.find((w) => w.id === escaped?.number)?.bounds,
                appeared.frame,
              )),
          2000,
        )
      ).value;
      check(
        "released window is back at its original frame",
        same(windowById(afterRelease, wNumber)?.bounds, originalFrame),
        { now: windowById(afterRelease, wNumber)?.bounds, originalFrame },
      );
      check(
        "guarded window is back where it appeared",
        !!appeared &&
          same(
            afterRelease.windows.find((w) => w.id === escaped?.number)?.bounds,
            appeared.frame,
          ),
        {
          now: afterRelease.windows.find((w) => w.id === escaped?.number)
            ?.bounds,
          appeared: appeared?.frame,
        },
      );

      const disabled = await desk("disable");
      collect(disabled);
      check(
        "disable removed the desk",
        disabled.data.destroyed === true,
        disabled,
      );
      const afterDisable = (
        await eventually(
          async () => probe(),
          (p) =>
            !!activatorOriginal &&
            same(windowById(p, aNumber)?.bounds, activatorOriginal.frame),
          2000,
        )
      ).value;
      check(
        "launched app's window restored to where it opened",
        !!activatorOriginal &&
          same(
            windowById(afterDisable, aNumber)?.bounds,
            activatorOriginal.frame,
          ),
        {
          now: windowById(afterDisable, aNumber)?.bounds,
          opened: activatorOriginal?.frame,
        },
      );
    } else {
      // Crash: the worker dies with a window on the desk; the next worker restores it.
      const status = await desk("status");
      const journal = String(status.data.journalPath);
      const entries = JSON.parse(await readFile(journal, "utf8")).entries;
      check(
        "crash journal records the original frame before the move",
        entries.length === 1 &&
          same(
            {
              x: entries[0].original.x,
              y: entries[0].original.y,
              width: entries[0].original.width,
              height: entries[0].original.height,
            },
            originalFrame,
          ),
        entries,
      );
      process.kill(workerPid, "SIGKILL");
      const gone = await eventually(
        probe,
        (p) => deskDisplays(p).length === 0,
        6000,
      );
      check("virtual display disappears with the crashed worker", gone.ok, {
        ms: gone.ms,
      });
      steps.push({
        relocatedBySystem: windowById(gone.value, wNumber)?.bounds,
      });
      let next = await call("macos_permissions");
      if (!next.ok) next = await call("macos_permissions");
      check(
        "a new worker started",
        next.ok && Number(next.data.pid) !== workerPid,
        { old: workerPid, new: next.data.pid },
      );
      workerPid = Number(next.data.pid);
      const restored = await eventually(
        probe,
        (p) => same(windowById(p, wNumber)?.bounds, originalFrame),
        8000,
      );
      check("window restored from the crash journal", restored.ok, {
        now: windowById(restored.value, wNumber)?.bounds,
        originalFrame,
      });
      const after = await desk("status");
      collect(after);
      check(
        "recovery recorded and journal cleared",
        ((after.data.lastRecovery as { restored?: unknown[] })?.restored
          ?.length ?? 0) === 1 && !existsSync(journal),
        after.data.lastRecovery,
      );
    }

    const final = await eventually(
      probe,
      (p) => deskDisplays(p).length === 0,
      5000,
    );
    check("no virtual display remains (CGGetOnlineDisplayList)", final.ok, {
      displays: final.value.displays,
    });
    check(
      "user displays unchanged after the cycle",
      baseline.displays.every((d) =>
        same(
          d.bounds,
          final.value.displays.find((f) => f.id === d.id)?.bounds,
          0,
        ),
      ),
    );
    // Apps re-lay out overlays asynchronously after a display change; let them settle.
    await sleep(1500);
    const cycleProbe = probe();
    const cycleMoves = moved(baseline, cycleProbe, fixturePids);
    const cycleResized = resizedInPlace(baseline, cycleProbe, fixturePids);
    if (cycleResized.length)
      note(
        "windows resized in place by under 2 % over the full cycle",
        "warn",
        cycleResized,
      );
    check(
      "no user window (layer 0) moved over the full cycle",
      cycleMoves.filter((w) => w.layer === 0).length === 0,
      cycleMoves.filter((w) => w.layer === 0),
    );
    const overlays = cycleMoves.filter((w) => w.layer !== 0);
    if (overlays.length)
      note(
        "overlay windows (layer > 0) repositioned by their own apps after the display change",
        "warn",
        overlays,
      );
    else check("no overlay window moved over the full cycle", true);
    await call("turn_ended");
  }
  outcome = checks.some((c) => c.status === "fail") ? "failed" : "passed";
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
