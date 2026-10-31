// Rust held-pointer cleanup E2E. After a real background button-down, cancellation, Pause,
// external input and target exit must retire authority and release exactly once where observable.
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
import { actionLockAvailable } from "./action-lock.js";
import {
  assertUserFocusKept,
  type BackgroundApp,
  frontmostApp,
  launchInBackground,
} from "./focus-guard.js";
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-pointer-cleanup-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const statePath = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Pointer Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-pointer-fixture",
);
const injector = resolve(artifact, "external-input");
const bundleId = "dev.novnski.macos-computer-use.fixture.pointer-cleanup";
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
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "inherit",
});
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Pointer Fixture</string><key>CFBundleExecutable</key><string>rust-pointer-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type Point = { x: number; y: number };
type PointerEvent = {
  kind: string;
  type?: string;
  sourcePid?: number;
};
type FixtureState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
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

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
const client = new Client({ name: "rust-pointer-cleanup", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "pointer-cleanup-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  }),
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
try {
  fixture = await launchInBackground(fixtureDirectory, [statePath], async () =>
    existsSync(statePath) ? (await readState()).pid : undefined,
  );
  app = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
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
    "pointer-cleanup host readiness",
  );
  await client.connect(transport);
  assert.ok(app.pid && userFront.pid > 0 && userFront.bundleId.length > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before pointer cleanup",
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
  const ownEvents = (state: FixtureState) =>
    state.events.filter(
      (event) => event.kind === "window_event" && event.sourcePid === app?.pid,
    );
  const hold = (
    observation: Observation,
    elementId: string,
    signal?: AbortSignal,
    button = "left",
  ) =>
    client.callTool(
      {
        name: "mcu_rust_click",
        arguments: {
          observation_id: observation.observationId,
          element_id: elementId,
          pointer_route: "pid",
          button,
          duration_ms: 5_000,
        },
      },
      { timeout: 30_000, signal },
    );
  const replay = (observation: Observation, elementId: string) =>
    client.callTool(
      {
        name: "mcu_rust_click",
        arguments: {
          observation_id: observation.observationId,
          element_id: elementId,
          pointer_route: "pid",
        },
      },
      { timeout: 30_000 },
    );
  const operatorCommand = async (value: Record<string, unknown>) => {
    await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
    await rename(operatorTemp, operatorPath);
    await eventually(
      async () => existsSync(operatorPath),
      (exists) => !exists,
      `operator command ${String(value.action)}`,
    );
  };

  await clear();
  const cancelledObservation = await observe();
  const cancelledTarget = target(cancelledObservation);
  const controller = new AbortController();
  const cancelled = hold(
    cancelledObservation,
    cancelledTarget.id,
    controller.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "left_down"),
    "cancelled pointer hold reached target",
  );
  controller.abort();
  const cancellationError = await cancelled;
  assert.match(cancellationError, /abort|cancel/i);
  const cancelledState = await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "cancelled pointer hold released",
  );
  assert.deepEqual(
    ownEvents(cancelledState).map((event) => event.type),
    ["left_down", "left_up"],
  );
  await eventually(
    actionLockAvailable,
    Boolean,
    "cancelled pointer hold released action lock",
  );
  const cancelledReplay = await replay(
    cancelledObservation,
    cancelledTarget.id,
  );
  assert.equal(cancelledReplay.isError, true, resultText(cancelledReplay));
  assert.match(resultText(cancelledReplay), /stale_observation/);
  records.push({ cancellationError, cancelled: ownEvents(cancelledState) });

  await clear();
  const pauseObservation = await observe();
  const pauseTarget = target(pauseObservation);
  const pausedHold = hold(pauseObservation, pauseTarget.id);
  await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "left_down"),
    "paused pointer hold reached target",
  );
  await operatorCommand({ action: "pause" });
  const paused = await pausedHold;
  const pauseText = resultText(paused);
  assert.equal(paused.isError, true, pauseText);
  assert.match(pauseText, /physical_input_interrupted|operator_paused/);
  const pausedState = await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "paused pointer hold released",
  );
  assert.deepEqual(
    ownEvents(pausedState).map((event) => event.type),
    ["left_down", "left_up"],
  );
  await operatorCommand({ action: "resume" });
  records.push({ pauseText, paused: ownEvents(pausedState) });

  await clear();
  await Bun.sleep(900);
  const interventionObservation = await observe();
  const interventionTarget = target(interventionObservation);
  const frame = interventionTarget.frame;
  assert.ok(frame);
  const point: Point = {
    x: frame.x + frame.width / 2,
    y: frame.y + frame.height / 2,
  };
  const interruptedHold = hold(interventionObservation, interventionTarget.id);
  await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "left_down"),
    "interrupted pointer hold reached target",
  );
  execFileSync(injector, [
    String(fixture.pid),
    "click",
    String(point.x),
    String(point.y),
  ]);
  const interrupted = await interruptedHold;
  const interventionText = resultText(interrupted);
  assert.equal(interrupted.isError, true, interventionText);
  assert.match(interventionText, /user_interaction_active/);
  assert.match(interventionText, /do not replay/);
  const interventionState = await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "interrupted pointer hold released",
  );
  assert.deepEqual(
    ownEvents(interventionState).map((event) => event.type),
    ["left_down", "left_up"],
  );
  records.push({ interventionText, interrupted: interventionState.events });

  await Bun.sleep(900);
  const exitObservation = await observe();
  const exitTarget = target(exitObservation);
  const exitingHold = hold(exitObservation, exitTarget.id, undefined, "right");
  await eventually(
    readState,
    (state) => ownEvents(state).some((event) => event.type === "right_down"),
    "target-exit pointer hold reached target",
  );
  fixture.kill();
  await fixture.exited;
  const exited = await exitingHold;
  const exitText = resultText(exited);
  assert.equal(exited.isError, true, exitText);
  assert.match(exitText, /app_terminated/);
  assert.match(exitText, /do not replay/);
  const exitReplay = await replay(exitObservation, exitTarget.id);
  assert.equal(exitReplay.isError, true, resultText(exitReplay));
  assert.match(resultText(exitReplay), /stale_observation/);
  records.push({ exitText });
  assertUserFocusKept(userFront, "Rust pointer abnormal cleanup");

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
        () => rejectExit(new Error("pointer-cleanup host did not exit")),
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
console.log(`rust pointer cleanup passed: ${artifact}`);
