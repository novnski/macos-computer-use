// Rust wheel-routing E2E. It proves calibrated direction, exact background window routing,
// foreground ownership/restoration, refusal before dispatch and cancellation without replay.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-scroll-routing-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const statePath = resolve(privateDirectory, "fixture.json");
const operatorPath = resolve(privateDirectory, "operator.json");
const operatorTemp = resolve(privateDirectory, "operator.tmp");
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const fixtureDirectory = resolve(artifact, "Rust Scroll Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-scroll-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.scroll-routing";
await mkdir(resolve(fixtureDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
execFileSync(
  "xcrun",
  [
    "swiftc",
    "-swift-version",
    "5",
    "-framework",
    "AppKit",
    "e2e/RustScrollFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Scroll Fixture</string><key>CFBundleExecutable</key><string>rust-scroll-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);
await writeFile(
  policyPath,
  `${JSON.stringify({ mode: "never", idleSeconds: 30 })}\n`,
  { mode: 0o600 },
);

type Point = { x: number; y: number };
type PointerEvent = {
  kind: string;
  type?: string;
  eventPoint?: Point;
  windowId?: number;
  handlingWindowId?: number;
  targetPid?: number;
  sourcePid?: number;
  scrollingDeltaX?: number;
  scrollingDeltaY?: number;
  continuous?: boolean;
  active?: boolean;
  hardwarePointer?: Point;
  axis?: "vertical" | "horizontal";
  value?: number;
  mode?: string;
  x?: number;
  y?: number;
};
type FixtureState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
  hardwarePointer: Point;
  clearGeneration: number;
  mode: string;
  scrollX: number;
  scrollY: number;
};
type Observation = {
  observationId: string;
  elements: {
    id: string;
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
type ScrollResult = {
  action: string;
  dispatched: boolean;
  observationId?: string;
  pointerRoute?: {
    route: "pid" | "foreground_session";
    windowId: number;
    point: Point;
    hardwarePointerMoved: boolean;
    previousPointer?: Point;
    pointerRestored?: boolean;
  };
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    restored: boolean;
  };
  scroll?: {
    direction: "up" | "down" | "left" | "right";
    amount: number;
    deltaX: number;
    deltaY: number;
    route?: "wheel_event" | "scroll_bar";
    effectDirection?: "requested" | "opposite" | "none" | "unverified";
    wheel?: "ignored" | "opposite";
    fallbackApplied?: boolean;
    axis?: {
      available: boolean;
      settable: boolean;
      beforeValue?: number;
      afterValue?: number;
      range?: number;
    };
    wheelInversion: {
      inverted: boolean;
      source: "override" | "measured" | "preference";
      naturalScrolling: boolean;
    };
  };
};
type OperatorStatus = { foregroundPolicy?: { mode?: string } };
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(statePath, "utf8"));
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(25);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const resultText = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";
const distance = (left: Point, right: Point) =>
  Math.hypot(left.x - right.x, left.y - right.y);

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
const client = new Client({ name: "rust-scroll-routing", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: {
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "scroll-routing-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  },
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
try {
  fixture = await launchInBackground(fixtureDirectory, [statePath], async () =>
    existsSync(statePath) ? (await readState()).pid : undefined,
  );
  app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_READY_FILE: readyPath,
      MACOS_COMPUTER_USE_STOP_FILE: stopPath,
      MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
      MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  app.stderr.on("data", (chunk) => {
    appStderr += String(chunk);
  });
  transport.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "scroll-routing host readiness",
  );
  await client.connect(transport);
  assert.ok(app.pid && fixture.pid > 0 && userFront.pid > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before scroll routing",
  );

  const observe = async (): Promise<Observation> => {
    const result = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 80, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return rustObservation<Observation>(result);
  };
  const target = (observation: Observation) => {
    const element = observation.elements.find(
      (candidate) => candidate.identifier === "rust.scroll.target",
    );
    assert.ok(element?.frame, JSON.stringify(observation.elements));
    return element;
  };
  const clear = async () => {
    const generation = (await readState()).clearGeneration;
    await writeFile(`${statePath}.cmd`, "clear\n");
    await eventually(
      readState,
      (state) =>
        state.clearGeneration > generation && state.events.length === 0,
      "clear scroll events",
    );
  };
  const fixtureMode = async (mode: string) => {
    await writeFile(`${statePath}.cmd`, `mode ${mode}\n`);
    await eventually(
      readState,
      (state) => state.mode === mode,
      `fixture mode ${mode}`,
    );
  };
  const wheelEvents = (state: FixtureState) =>
    state.events.filter(
      (event) => event.kind === "window_event" && event.type === "scroll",
    );
  const scroll = (
    observation: Observation,
    elementId: string,
    direction: string,
    amount: number,
    foreground = false,
    signal?: AbortSignal,
  ) =>
    client.callTool(
      {
        name: "mcu_rust_scroll",
        arguments: {
          observation_id: observation.observationId,
          element_id: elementId,
          direction,
          amount,
          ...(foreground ? { foreground: "lease" } : {}),
        },
      },
      { timeout: 30_000, signal },
    );
  const command = async (value: Record<string, unknown>) => {
    await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
    await rename(operatorTemp, operatorPath);
    await eventually(
      async () => existsSync(operatorPath),
      (exists) => !exists,
      `operator command ${String(value.action)}`,
    );
  };
  const operatorStatus = async (): Promise<OperatorStatus> => {
    const result = await client.callTool(
      { name: "mcu_rust_operator_status", arguments: {} },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return JSON.parse(text) as OperatorStatus;
  };

  const pointerBefore = (await readState()).hardwarePointer;
  for (const [direction, deltaX, deltaY] of [
    ["up", 0, 137],
    ["down", 0, -137],
    ["left", 137, 0],
    ["right", -137, 0],
  ] as const) {
    await clear();
    const observation = await observe();
    const element = target(observation);
    const response = await scroll(observation, element.id, direction, 137);
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    const result = JSON.parse(text) as ScrollResult;
    assert.equal(result.action, "CGEventScroll");
    assert.equal(result.pointerRoute?.route, "pid");
    assert.equal(result.pointerRoute?.hardwarePointerMoved, false);
    assert.equal(result.scroll?.direction, direction);
    assert.equal(result.scroll?.amount, 137);
    assert.equal(result.scroll?.deltaX, deltaX);
    assert.equal(result.scroll?.deltaY, deltaY);
    assert.deepEqual(result.scroll?.wheelInversion, {
      inverted: false,
      source: "measured",
      naturalScrolling: true,
    });
    assert.equal(result.scroll?.route, "wheel_event");
    assert.equal(result.scroll?.effectDirection, "requested");
    assert.equal(result.scroll?.fallbackApplied, false);
    assert.equal(result.scroll?.axis?.available, true);
    assert.equal(result.scroll?.axis?.settable, true);
    const state = await eventually(
      readState,
      (candidate) => wheelEvents(candidate).length === 1,
      `background ${direction} scroll`,
    );
    const [event] = wheelEvents(state);
    assert.equal(event.scrollingDeltaX, deltaX);
    assert.equal(event.scrollingDeltaY, deltaY);
    // CoreGraphics uses these fields to select the destination but clears them before AppKit
    // exposes a received wheel. Receipt by this target view plus the routed center/PIDs is the
    // durable proof; tolerate the selected id as well if a newer macOS preserves it.
    assert.ok(
      event.windowId === 0 || event.windowId === result.pointerRoute?.windowId,
      JSON.stringify(event),
    );
    assert.ok(
      event.handlingWindowId === 0 ||
        event.handlingWindowId === result.pointerRoute?.windowId,
      JSON.stringify(event),
    );
    assert.equal(event.targetPid, fixture.pid);
    assert.equal(event.sourcePid, app.pid);
    assert.equal(event.active, false);
    assert.equal(event.continuous, true);
    assert.ok(
      distance(
        event.eventPoint ?? { x: 0, y: 0 },
        result.pointerRoute?.point ?? { x: 1, y: 1 },
      ) <= 1,
      JSON.stringify(event),
    );
    assert.ok(distance(state.hardwarePointer, pointerBefore) <= 1);
    assertUserFocusKept(userFront, `background Rust ${direction} scroll`);
    records.push({ direction, result, event });
  }

  for (const mode of ["ignored", "opposite"] as const) {
    await clear();
    await fixtureMode(mode);
    const before = await readState();
    const observation = await observe();
    const element = target(observation);
    const response = await scroll(observation, element.id, "down", 100);
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    const result = JSON.parse(text) as ScrollResult;
    assert.equal(result.scroll?.route, "scroll_bar");
    assert.equal(result.scroll?.wheel, mode);
    assert.equal(result.scroll?.effectDirection, "requested");
    assert.equal(result.scroll?.fallbackApplied, true);
    assert.equal(result.scroll?.axis?.available, true);
    assert.equal(result.scroll?.axis?.settable, true);
    assert.ok(
      (result.scroll?.axis?.afterValue ?? 0) >
        (result.scroll?.axis?.beforeValue ?? 1),
    );
    const state = await eventually(
      readState,
      (candidate) => candidate.events.some((event) => event.kind === "bar_set"),
      `${mode} wheel scrollbar repair`,
    );
    assert.equal(
      state.events.filter((event) => event.kind === "bar_set").length,
      1,
    );
    assert.ok(
      state.scrollY > before.scrollY,
      JSON.stringify({ before, state }),
    );
    records.push({ mode, before, result, state });
  }

  for (const mode of ["missing", "unsettable"] as const) {
    await clear();
    await fixtureMode(mode);
    const observation = await observe();
    const element = target(observation);
    const response = await scroll(observation, element.id, "down", 100);
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    const result = JSON.parse(text) as ScrollResult;
    assert.equal(result.scroll?.route, "wheel_event");
    assert.equal(
      result.scroll?.effectDirection,
      mode === "missing" ? "unverified" : "none",
    );
    assert.equal(result.scroll?.fallbackApplied, false);
    assert.equal(result.scroll?.axis?.available, mode === "unsettable");
    assert.equal(result.scroll?.axis?.settable, false);
    const state = await readState();
    assert.equal(
      state.events.filter((event) => event.kind === "bar_set").length,
      0,
    );
    records.push({ mode, result, state });
  }

  const invalidObservation = await observe();
  const invalidTarget = target(invalidObservation);
  for (const amount of [0, 3_001]) {
    const invalid = await scroll(
      invalidObservation,
      invalidTarget.id,
      "down",
      amount,
    );
    const text = resultText(invalid);
    assert.equal(invalid.isError, true, text);
    assert.match(text, /invalid_input/);
  }
  await clear();
  const denied = await scroll(
    invalidObservation,
    invalidTarget.id,
    "down",
    137,
    true,
  );
  const deniedText = resultText(denied);
  assert.equal(denied.isError, true, deniedText);
  assert.match(deniedText, /foreground_blocked_by_policy/);
  assert.deepEqual((await readState()).events, []);
  assertUserFocusKept(userFront, "foreground scroll policy refusal");

  await command({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 30,
  });
  await eventually(
    operatorStatus,
    (status) => status.foregroundPolicy?.mode === "always",
    "always foreground policy applied",
  );
  const foreground = await scroll(
    invalidObservation,
    invalidTarget.id,
    "down",
    137,
    true,
  );
  const foregroundText = resultText(foreground);
  assert.equal(foreground.isError, false, foregroundText);
  const foregroundResult = JSON.parse(foregroundText) as ScrollResult;
  assert.equal(foregroundResult.pointerRoute?.route, "foreground_session");
  assert.equal(foregroundResult.pointerRoute?.hardwarePointerMoved, true);
  assert.equal(foregroundResult.pointerRoute?.pointerRestored, true);
  assert.equal(foregroundResult.foregroundLease?.targetPid, fixture.pid);
  assert.equal(foregroundResult.foregroundLease?.previousPid, userFront.pid);
  assert.equal(foregroundResult.foregroundLease?.restored, true);
  const foregroundState = await eventually(
    readState,
    (state) => wheelEvents(state).length === 1,
    "foreground scroll",
  );
  assert.equal(wheelEvents(foregroundState)[0]?.active, true);
  assert.ok(distance(foregroundState.hardwarePointer, pointerBefore) <= 1);
  assertUserFocusKept(userFront, "foreground Rust scroll");
  records.push({ deniedText, foregroundResult, foregroundState });

  await clear();
  await fixtureMode("delayed");
  const cancelObservation = await observe();
  const cancelTarget = target(cancelObservation);
  const controller = new AbortController();
  const cancelled = scroll(
    cancelObservation,
    cancelTarget.id,
    "down",
    137,
    true,
    controller.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    readState,
    (state) => wheelEvents(state).length === 1,
    "cancelled foreground scroll reached target",
  );
  controller.abort();
  const cancellationError = await cancelled;
  assert.match(cancellationError, /abort|cancel/i);
  const cancelledState = await eventually(
    readState,
    (state) => distance(state.hardwarePointer, pointerBefore) <= 1,
    "cancelled scroll restored cursor",
  );
  assert.equal(wheelEvents(cancelledState).length, 1);
  assert.ok(distance(cancelledState.hardwarePointer, pointerBefore) <= 1);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "cancelled scroll restored front process",
  );
  const delayedState = await eventually(
    readState,
    (state) => state.events.some((event) => event.kind === "content_scroll"),
    "delayed target movement completed after cancellation",
  );
  assert.equal(
    delayedState.events.filter((event) => event.kind === "bar_set").length,
    0,
  );
  assertUserFocusKept(userFront, "cancelled foreground Rust scroll");
  records.push({ cancellationError, cancelledState, delayedState });

  await client.callTool(
    { name: "mcu_rust_turn_ended", arguments: {} },
    { timeout: 30_000 },
  );
  await client.close();
  const exitPromise = childExit(app);
  await writeFile(stopPath, "stop\n");
  hostExit = await Promise.race([
    exitPromise,
    new Promise<never>((_, rejectExit) =>
      setTimeout(
        () => rejectExit(new Error("scroll-routing host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await client.close().catch(() => {});
  if (app && app.exitCode === null) app.kill("SIGTERM");
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      userFront,
      records,
      hostExit,
      socketRemoved: !existsSync(socketPath),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust scroll routing passed: ${artifact}`);
