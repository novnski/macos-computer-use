// Rust drag slider effect E2E: verified mouse movement or one retained AXValue repair, never replay.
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
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-drag-slider-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const statePath = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Drag Slider Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-drag-slider-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.drag-slider";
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
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Drag Slider Fixture</string><key>CFBundleExecutable</key><string>rust-drag-slider-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type Point = { x: number; y: number };
type FixtureEvent = { kind: string; value?: number; mode?: string };
type FixtureState = {
  pid: number;
  active: boolean;
  events: FixtureEvent[];
  hardwarePointer: Point;
  clearGeneration: number;
  sliderMode: string;
  sliderValue: number;
};
type Observation = {
  observationId: string;
  elements: {
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
};
type DragResult = {
  drag?: {
    route?: "mouse_events" | "slider_value";
    mouseEventsIgnored?: boolean;
    fallbackApplied?: boolean;
    fallbackError?: string;
    beforeValue?: number;
    afterValue?: number;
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

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
const client = new Client({ name: "rust-drag-slider", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "drag-slider-session",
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
    "slider host readiness",
  );
  await client.connect(transport);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground",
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
  const sliderPath = (observation: Observation, count = 2): Point[] => {
    const frame = observation.elements.find(
      (element) => element.identifier === "rust.drag.slider",
    )?.frame;
    assert.ok(frame, JSON.stringify(observation.elements));
    if (count === 20)
      return Array.from({ length: 20 }, (_, index) => ({
        x: frame.x + 20 + (index % 2) * (frame.width - 40),
        y: frame.y + frame.height / 2,
      }));
    return [
      { x: frame.x + 20, y: frame.y + frame.height / 2 },
      { x: frame.x + frame.width - 20, y: frame.y + frame.height / 2 },
    ];
  };
  const clear = async () => {
    const generation = (await readState()).clearGeneration;
    await writeFile(`${statePath}.cmd`, "clear\n");
    await eventually(
      readState,
      (state) =>
        state.clearGeneration > generation && state.events.length === 0,
      "clear slider events",
    );
  };
  const mode = async (value: string) => {
    await writeFile(`${statePath}.cmd`, `slider-mode ${value}\n`);
    await eventually(
      readState,
      (state) => state.sliderMode === value,
      `slider mode ${value}`,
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

  for (const currentMode of [
    "normal",
    "ignored",
    "unsettable",
    "changed",
  ] as const) {
    await clear();
    await mode(currentMode);
    const observation = await observe();
    const response = await drag(
      observation.observationId,
      sliderPath(observation),
    );
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    const result = JSON.parse(text) as DragResult;
    const state = await readState();
    const sets = state.events.filter((event) => event.kind === "slider_set");
    if (currentMode === "normal") {
      assert.equal(result.drag?.route, "mouse_events");
      assert.equal(result.drag?.fallbackApplied, false);
      assert.equal(sets.length, 0);
      assert.ok(state.sliderValue > 0.8);
    } else if (currentMode === "ignored") {
      assert.equal(result.drag?.route, "slider_value");
      assert.equal(result.drag?.mouseEventsIgnored, true);
      assert.equal(result.drag?.fallbackApplied, true);
      assert.equal(sets.length, 1);
      assert.ok(state.sliderValue > 0.8);
    } else {
      assert.equal(result.drag?.route, "mouse_events");
      assert.equal(result.drag?.fallbackApplied, false);
      assert.equal(sets.length, 0);
    }
    assertUserFocusKept(userFront, `Rust drag slider ${currentMode}`);
    records.push({ mode: currentMode, result, state });
  }

  await clear();
  await mode("ignored");
  const cancelObservation = await observe();
  const controller = new AbortController();
  const pending = drag(
    cancelObservation.observationId,
    sliderPath(cancelObservation, 20),
    controller.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    readState,
    (state) => state.events.some((event) => event.kind === "slider_move"),
    "cancelled slider move",
  );
  controller.abort();
  assert.match(await pending, /abort|cancel/i);
  const cancelled = await eventually(
    readState,
    (state) => state.events.some((event) => event.kind === "slider_up"),
    "cancelled slider release",
  );
  assert.equal(
    cancelled.events.filter((event) => event.kind === "slider_set").length,
    0,
  );
  assertUserFocusKept(userFront, "cancelled Rust drag slider");
  records.push({ cancelled });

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
        () => rejectExit(new Error("slider host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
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
console.log(`rust drag slider passed: ${artifact}`);
