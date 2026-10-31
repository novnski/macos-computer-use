// Rust background drag E2E. It proves one-window authority, multi-segment interpolation and
// last-delivered-point button-up cleanup without focus or hardware-pointer movement.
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
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-drag-routing-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const statePath = resolve(privateDirectory, "fixture.json");
const operatorPath = resolve(privateDirectory, "operator.json");
const operatorTemp = resolve(privateDirectory, "operator.tmp");
const fixtureDirectory = resolve(artifact, "Rust Drag Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-drag-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.drag-routing";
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
    "e2e/RustDragFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Drag Fixture</string><key>CFBundleExecutable</key><string>rust-drag-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type Point = { x: number; y: number };
type DragEvent = {
  kind: "drag_down" | "drag_move" | "drag_up";
  eventPoint: Point;
  windowId: number;
  handlingWindowId: number;
  targetPid: number;
  sourcePid: number;
  active: boolean;
  hardwarePointer: Point;
};
type FixtureState = {
  pid: number;
  active: boolean;
  events: DragEvent[];
  hardwarePointer: Point;
  clearGeneration: number;
  exitsOnDown: boolean;
};
type Observation = {
  observationId: string;
  elements: {
    id: string;
    role?: string;
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
type DragResult = {
  action: string;
  observationId?: string;
  pointerRoute?: {
    route: string;
    windowId: number;
    hardwarePointerMoved: boolean;
    buttonReleased?: boolean;
  };
  drag?: {
    inputPoints: number;
    dispatchedPoints: number;
    pointsPerSegment: number;
    buttonReleased: boolean;
  };
};
type OperatorStatus = { paused: boolean };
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
const resultText = (result: { content: { type: string; text?: string }[] }) =>
  result.content.find((item) => item.type === "text")?.text ?? "";
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const distance = (left: Point, right: Point) =>
  Math.hypot(left.x - right.x, left.y - right.y);

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
const client = new Client({ name: "rust-drag-routing", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "drag-routing-session",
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
    "drag host readiness",
  );
  await client.connect(transport);
  assert.ok(app.pid && fixture.pid > 0 && userFront.pid > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before drag",
  );

  const observe = async (): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 100, max_depth: 12 },
      },
      { timeout: 30_000 },
    );
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    return rustObservation<Observation>(response);
  };
  const pad = (observation: Observation) => {
    const element = observation.elements.find(
      (candidate) => candidate.identifier === "rust.drag.pad",
    );
    assert.ok(element?.frame, JSON.stringify(observation.elements));
    return { ...element, frame: element.frame };
  };
  const clear = async () => {
    const generation = (await readState()).clearGeneration;
    await writeFile(`${statePath}.cmd`, "clear\n");
    await eventually(
      readState,
      (state) =>
        state.clearGeneration > generation && state.events.length === 0,
      "clear drag events",
    );
  };
  const drag = (observationId: string, points: Point[], signal?: AbortSignal) =>
    client.callTool(
      {
        name: "mcu_rust_drag",
        arguments: { observation_id: observationId, points },
      },
      { timeout: 30_000, signal },
    );
  const operatorCommand = async (action: "pause" | "resume") => {
    await writeFile(operatorTemp, `${JSON.stringify({ action })}\n`);
    await rename(operatorTemp, operatorPath);
    await eventually(
      async () => existsSync(operatorPath),
      (exists) => !exists,
      `operator ${action}`,
    );
  };
  const operatorStatus = async (): Promise<OperatorStatus> => {
    const result = await client.callTool(
      { name: "mcu_rust_operator_status", arguments: {} },
      { timeout: 30_000 },
    );
    return JSON.parse(resultText(result)) as OperatorStatus;
  };
  const pathFor = (observation: Observation): Point[] => {
    const frame = pad(observation).frame;
    return [
      { x: frame.x + 20, y: frame.y + 20 },
      { x: frame.x + frame.width - 20, y: frame.y + 20 },
      { x: frame.x + frame.width - 20, y: frame.y + frame.height - 20 },
      { x: frame.x + 20, y: frame.y + frame.height - 20 },
      { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 },
    ];
  };

  const pointerBefore = (await readState()).hardwarePointer;
  const observation = await observe();
  const path = pathFor(observation);
  for (const invalidPoints of [
    [path[0]],
    Array.from({ length: 21 }, (_, index) => ({
      x: path[0].x + index,
      y: path[0].y,
    })),
    [path[0], { x: -5_000, y: -5_000 }],
  ]) {
    const invalid = await drag(observation.observationId, invalidPoints);
    const text = resultText(invalid);
    assert.equal(invalid.isError, true, text);
    assert.match(text, /invalid_drag_path|outside_app_window/);
  }
  const response = await drag(observation.observationId, path);
  const text = resultText(response);
  assert.equal(response.isError, false, text);
  const result = JSON.parse(text) as DragResult;
  assert.equal(result.action, "CGEventPointerDrag");
  assert.equal(result.pointerRoute?.route, "pid");
  assert.equal(result.pointerRoute?.hardwarePointerMoved, false);
  assert.equal(result.pointerRoute?.buttonReleased, true);
  assert.equal(result.drag?.inputPoints, 5);
  assert.equal(result.drag?.pointsPerSegment, 10);
  assert.equal(result.drag?.dispatchedPoints, 40);
  assert.equal(result.drag?.buttonReleased, true);
  const normalState = await eventually(
    readState,
    (state) => state.events.some((event) => event.kind === "drag_up"),
    "normal drag up",
  );
  assert.equal(
    normalState.events.filter((event) => event.kind === "drag_down").length,
    1,
  );
  assert.equal(
    normalState.events.filter((event) => event.kind === "drag_up").length,
    1,
  );
  const moves = normalState.events.filter(
    (event) => event.kind === "drag_move",
  );
  assert.ok(moves.length >= 20, `coalesced drag moves: ${moves.length}`);
  const down = normalState.events.find((event) => event.kind === "drag_down");
  const up = normalState.events.find((event) => event.kind === "drag_up");
  assert.ok(down && up);
  assert.ok(distance(down.eventPoint, path[0]) <= 1);
  const finalPoint = path.at(-1);
  assert.ok(finalPoint);
  assert.ok(distance(up.eventPoint, finalPoint) <= 1);
  for (const [index, corner] of path.slice(1, 4).entries()) {
    const step =
      Math.max(
        distance(path[index], corner),
        distance(corner, path[index + 2]),
      ) / 10;
    assert.ok(
      moves.some((event) => distance(event.eventPoint, corner) <= step + 1),
      `drag missed corner ${JSON.stringify(corner)}`,
    );
  }
  assert.ok(normalState.events.every((event) => event.active === false));
  assert.ok(distance(normalState.hardwarePointer, pointerBefore) <= 1);
  assertUserFocusKept(userFront, "background Rust drag path");
  records.push({
    invalidAuthorityReused: true,
    result,
    events: normalState.events,
  });

  const longDrag = async (mode: "cancel" | "pause") => {
    await clear();
    const current = await observe();
    const frame = pad(current).frame;
    const points = Array.from({ length: 20 }, (_, index) => ({
      x: frame.x + 30 + (index % 2) * (frame.width - 60),
      y: frame.y + 30 + (index / 2) * 5,
    }));
    if (mode === "cancel") {
      const controller = new AbortController();
      const pending = drag(
        current.observationId,
        points,
        controller.signal,
      ).then(
        () => "unexpected success",
        (error: unknown) => String(error),
      );
      await eventually(
        readState,
        (state) => state.events.some((event) => event.kind === "drag_move"),
        "cancel drag move",
      );
      controller.abort();
      const error = await pending;
      assert.match(error, /abort|cancel/i);
    } else {
      const pending = drag(current.observationId, points);
      await eventually(
        readState,
        (state) => state.events.some((event) => event.kind === "drag_move"),
        "pause drag move",
      );
      await operatorCommand("pause");
      const refused = await pending;
      assert.equal(refused.isError, true, resultText(refused));
      await operatorCommand("resume");
      await eventually(
        operatorStatus,
        (status) => status.paused === false,
        "operator resumed",
      );
    }
    const released = await eventually(
      readState,
      (state) => state.events.some((event) => event.kind === "drag_up"),
      `${mode} drag release`,
    );
    assert.equal(
      released.events.filter((event) => event.kind === "drag_down").length,
      1,
    );
    assert.equal(
      released.events.filter((event) => event.kind === "drag_up").length,
      1,
    );
    const lastMove = released.events
      .filter((event) => event.kind === "drag_move")
      .at(-1);
    const release = released.events.find((event) => event.kind === "drag_up");
    assert.ok(lastMove && release);
    assert.ok(distance(lastMove.eventPoint, release.eventPoint) <= 1);
    const count = released.events.length;
    await Bun.sleep(200);
    assert.equal((await readState()).events.length, count);
    assert.ok(distance(released.hardwarePointer, pointerBefore) <= 1);
    assertUserFocusKept(userFront, `background Rust ${mode} drag`);
    records.push({ mode, events: released.events });
  };
  await longDrag("cancel");
  await longDrag("pause");

  await clear();
  await writeFile(`${statePath}.cmd`, "exit-on-down\n");
  await eventually(
    readState,
    (state) => state.exitsOnDown,
    "exit-on-down armed",
  );
  const exitObservation = await observe();
  const exiting = await drag(
    exitObservation.observationId,
    pathFor(exitObservation),
  );
  const exitText = resultText(exiting);
  assert.equal(exiting.isError, true, exitText);
  assert.match(exitText, /app_terminated/);
  await fixture.exited;
  assertUserFocusKept(userFront, "target exit during background Rust drag");
  records.push({ targetExit: exitText });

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
      setTimeout(() => rejectExit(new Error("drag host did not exit")), 5_000),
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
  `${JSON.stringify({ outcome: "passed", userFront, records, hostExit }, null, 2)}\n`,
);
console.log(`rust drag routing passed: ${artifact}`);
