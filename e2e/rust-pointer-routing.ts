// Background Rust pointer-route E2E. Observed element centers must reach the exact target window
// through PID, SkyLight and primer routes without activating the app or moving the real pointer.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  appBinary,
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-pointer-routing-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const statePath = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Pointer Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-pointer-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.pointer-routing";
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
    "e2e/RustPointerFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Pointer Fixture</string><key>CFBundleExecutable</key><string>rust-pointer-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type Point = { x: number; y: number };
type PointerEvent = {
  kind: string;
  type?: string;
  eventPoint?: Point;
  windowId?: number;
  handlingWindowId?: number;
  targetPid?: number;
  sourcePid?: number;
  active?: boolean;
  hardwarePointer?: Point;
};
type FixtureState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
  hardwarePointer: Point;
  clearGeneration: number;
};
type Observation = {
  observationId: string;
  elements: {
    id: string;
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
type PointerResult = {
  action: string;
  dispatched: boolean;
  observationId?: string;
  pointerRoute?: {
    route: "pid" | "skylight" | "skylight_primer";
    appKind: "appkit" | "chromium";
    requestedRoute: string;
    skylightAvailable: boolean;
    skylightAliasesCoreGraphics: boolean;
    primerSent: boolean;
    windowId: number;
    point: Point;
    hardwarePointerMoved: boolean;
    buttonReleased?: boolean;
  };
};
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
  timeoutMs = 8_000,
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
const client = new Client({ name: "rust-pointer-routing", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "pointer-routing-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  }),
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
try {
  fixture = await launchInBackground(fixtureDirectory, [statePath], async () =>
    existsSync(statePath) ? (await readState()).pid : undefined,
  );
  app = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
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
    "pointer-routing host readiness",
  );
  await client.connect(transport);
  assert.ok(userFront.pid > 0 && userFront.bundleId.length > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before pointer routing",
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
      (candidate) => candidate.identifier === "rust.pointer.target",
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
      "clear",
    );
  };
  const routeEvents = (state: FixtureState) =>
    state.events.filter((event) => event.kind === "window_event");
  const callMove = (
    observation: Observation,
    elementId: string,
    pointerRoute?: string,
  ) =>
    client.callTool(
      {
        name: "mcu_rust_move",
        arguments: {
          observation_id: observation.observationId,
          element_id: elementId,
          ...(pointerRoute ? { pointer_route: pointerRoute } : {}),
        },
      },
      { timeout: 30_000 },
    );
  const callClick = (
    observation: Observation,
    elementId: string,
    pointerRoute: string,
  ) =>
    client.callTool(
      {
        name: "mcu_rust_click",
        arguments: {
          observation_id: observation.observationId,
          element_id: elementId,
          pointer_route: pointerRoute,
        },
      },
      { timeout: 30_000 },
    );

  const pointerBefore = (await readState()).hardwarePointer;
  // AppKit hover machinery follows the real cursor, so a background move on the automatic route
  // refuses before anything is sent (native-actions-experiment.md, Hover). An explicit route
  // still sends window-routed mouseMoved events for views that handle them, as this fixture does.
  await clear();
  const autoObservation = await observe();
  const autoMove = await callMove(autoObservation, target(autoObservation).id);
  const autoMoveText = resultText(autoMove);
  assert.equal(autoMove.isError, true, autoMoveText);
  assert.match(autoMoveText, /hover_requires_foreground/);
  assert.deepEqual(routeEvents(await readState()), []);
  const moveObservation = await observe();
  const moveTarget = target(moveObservation);
  const moved = await callMove(moveObservation, moveTarget.id, "pid");
  const movedText = resultText(moved);
  assert.equal(moved.isError, false, movedText);
  const moveResult = JSON.parse(movedText) as PointerResult;
  assert.equal(moveResult.action, "CGEventPointerMove");
  assert.equal(moveResult.pointerRoute?.route, "pid");
  assert.equal(moveResult.pointerRoute?.requestedRoute, "pid");
  assert.equal(moveResult.pointerRoute?.hardwarePointerMoved, false);
  const movedState = await eventually(
    readState,
    (state) => routeEvents(state).some((event) => event.type === "moved"),
    "background pointer move",
  );
  assert.equal(movedState.active, false);
  assert.ok(distance(pointerBefore, movedState.hardwarePointer) <= 1);
  assertUserFocusKept(userFront, "background Rust pointer move");

  await clear();
  const pidObservation = await observe();
  const pidTarget = target(pidObservation);
  const invalidCount = await client.callTool(
    {
      name: "mcu_rust_click",
      arguments: {
        observation_id: pidObservation.observationId,
        element_id: pidTarget.id,
        count: 0,
      },
    },
    { timeout: 30_000 },
  );
  const invalidCountText = resultText(invalidCount);
  assert.equal(invalidCount.isError, true, invalidCountText);
  assert.match(invalidCountText, /invalid_input/);
  const invalidDuration = await client.callTool(
    {
      name: "mcu_rust_click",
      arguments: {
        observation_id: pidObservation.observationId,
        element_id: pidTarget.id,
        duration_ms: 120_001,
      },
    },
    { timeout: 30_000 },
  );
  const invalidDurationText = resultText(invalidDuration);
  assert.equal(invalidDuration.isError, true, invalidDurationText);
  assert.match(invalidDurationText, /invalid_input/);
  const clicked = await callClick(pidObservation, pidTarget.id, "pid");
  const clickedText = resultText(clicked);
  assert.equal(clicked.isError, false, clickedText);
  const pidResult = JSON.parse(clickedText) as PointerResult;
  assert.equal(pidResult.action, "CGEventPointerClick");
  assert.equal(pidResult.pointerRoute?.route, "pid");
  assert.equal(pidResult.pointerRoute?.buttonReleased, true);
  const pidState = await eventually(
    readState,
    (state) => routeEvents(state).some((event) => event.type === "left_up"),
    "PID click down/up",
  );
  const pidEvents = routeEvents(pidState);
  assert.deepEqual(
    pidEvents.map((event) => event.type),
    ["left_down", "left_up"],
  );
  for (const event of pidEvents) {
    assert.equal(event.windowId, pidResult.pointerRoute?.windowId);
    assert.equal(event.handlingWindowId, pidResult.pointerRoute?.windowId);
    assert.equal(event.targetPid, fixture.pid);
    assert.equal(event.sourcePid, app.pid);
    assert.equal(event.active, false);
    assert.ok(
      distance(
        event.eventPoint ?? { x: 0, y: 0 },
        pidResult.pointerRoute?.point ?? { x: 1, y: 1 },
      ) <= 1,
    );
  }
  assert.ok(distance(pointerBefore, pidState.hardwarePointer) <= 1);

  await clear();
  const skyObservation = await observe();
  const skyTarget = target(skyObservation);
  const sky = await callClick(skyObservation, skyTarget.id, "skylight");
  const skyText = resultText(sky);
  assert.equal(sky.isError, false, skyText);
  const skyResult = JSON.parse(skyText) as PointerResult;
  assert.equal(skyResult.pointerRoute?.route, "skylight");
  assert.equal(skyResult.pointerRoute?.skylightAvailable, true);
  await eventually(
    readState,
    (state) => routeEvents(state).some((event) => event.type === "left_up"),
    "SkyLight click down/up",
  );

  await clear();
  const primerObservation = await observe();
  const primerTarget = target(primerObservation);
  const primer = await callClick(
    primerObservation,
    primerTarget.id,
    "skylight_primer",
  );
  const primerText = resultText(primer);
  assert.equal(primer.isError, false, primerText);
  const primerResult = JSON.parse(primerText) as PointerResult;
  assert.equal(primerResult.pointerRoute?.route, "skylight_primer");
  assert.equal(primerResult.pointerRoute?.primerSent, true);
  const primerState = await eventually(
    readState,
    (state) =>
      routeEvents(state).filter((event) => event.type === "left_up").length >=
      2,
    "SkyLight primer and click pairs",
  );
  assert.ok(distance(pointerBefore, primerState.hardwarePointer) <= 1);
  assertUserFocusKept(userFront, "background Rust pointer routes");

  records.push({
    pointerBefore,
    invalidCountText,
    invalidDurationText,
    moveResult,
    movedState,
    pidResult,
    pidEvents,
    skyResult,
    primerResult,
    primerEvents: routeEvents(primerState),
  });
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
        () => rejectExit(new Error("pointer-routing host did not exit")),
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
console.log(`rust pointer routing passed: ${artifact}`);
