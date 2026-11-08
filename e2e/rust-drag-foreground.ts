// Foreground Rust drag lease: path fidelity at the real cursor and exact full-screen user restore.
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
import { cancelledActionSettled } from "./rust-pointer-foreground-holds.js";
import {
  foregroundBaselineReady,
  readForegroundBaseline,
  settledObservation,
} from "./rust-pointer-foreground-support.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-drag-fg-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator.json");
const operatorTemp = resolve(privateDirectory, "operator.tmp");
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const userStatePath = resolve(privateDirectory, "user.json");
const targetStatePath = resolve(privateDirectory, "target.json");
const userDirectory = resolve(artifact, "User Fixture.app");
const targetDirectory = resolve(artifact, "Drag Fixture.app");
const userBinary = resolve(userDirectory, "Contents/MacOS/user-fixture");
const targetBinary = resolve(targetDirectory, "Contents/MacOS/drag-fixture");
const userBundle = "dev.novnski.macos-computer-use.fixture.drag-user";
const targetBundle = "dev.novnski.macos-computer-use.fixture.drag-fg";
await mkdir(resolve(userDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(targetDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
for (const [source, output] of [
  ["e2e/RustUserWindowFixture.swift", userBinary],
  ["e2e/RustDragFixture.swift", targetBinary],
] as const) {
  execFileSync(
    "xcrun",
    [
      "swiftc",
      "-swift-version",
      "5",
      "-framework",
      "AppKit",
      source,
      "-o",
      output,
    ],
    { cwd: root, stdio: "inherit" },
  );
}
await writeFile(
  resolve(userDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${userBundle}</string><key>CFBundleName</key><string>User Fixture</string><key>CFBundleExecutable</key><string>user-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
await writeFile(
  resolve(targetDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${targetBundle}</string><key>CFBundleName</key><string>Drag Fixture</string><key>CFBundleExecutable</key><string>drag-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(userDirectory);
signForTests(targetDirectory);
await writeFile(
  policyPath,
  `${JSON.stringify({ mode: "never", idleSeconds: 30 })}\n`,
  { mode: 0o600 },
);

type Point = { x: number; y: number };
type UserState = {
  pid: number;
  active: boolean;
  keyWindow: string;
  keyWindowId: number;
  primaryWindowId: number;
  secondaryWindowId: number;
  secondaryFullScreen: boolean;
  hardwarePointer: Point;
};
type DragEvent = {
  kind: "drag_down" | "drag_move" | "drag_up";
  eventPoint: Point;
  hardwarePointer: Point;
  active: boolean;
};
type TargetState = {
  pid: number;
  active: boolean;
  events: DragEvent[];
  hardwarePointer: Point;
  clearGeneration: number;
};
type Observation = {
  observationId: string;
  elements: {
    identifier?: string;
    frame?: { x: number; y: number; width: number; height: number };
  }[];
  windows?: { windowId?: number; bounds?: unknown; onScreen?: boolean }[];
};
type DragResult = {
  pointerRoute?: {
    route: string;
    hardwarePointerMoved: boolean;
    previousPointer?: Point;
    pointerRestored?: boolean;
    buttonReleased?: boolean;
  };
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    restored: boolean;
    keyWindowRestored?: boolean;
  };
  drag?: { dispatchedPoints: number; buttonReleased: boolean };
};
type OperatorStatus = {
  paused: boolean;
  foregroundPolicy?: { mode?: string };
  focusGuard?: { targets: { pid: number; inFlight?: number }[] };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readUser = async (): Promise<UserState> =>
  JSON.parse(await readFile(userStatePath, "utf8"));
const readTarget = async (): Promise<TargetState> =>
  JSON.parse(await readFile(targetStatePath, "utf8"));
const distance = (left: Point, right: Point) =>
  Math.hypot(left.x - right.x, left.y - right.y);
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 12_000,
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

const originalFront = frontmostApp();
let userFixture: BackgroundApp | undefined;
let targetFixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
let pointerBefore!: Point;
const client = new Client({ name: "rust-drag-foreground", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "drag-foreground-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  }),
  stderr: "pipe",
});
const records: Record<string, unknown>[] = [];
try {
  userFixture = await launchInBackground(
    userDirectory,
    [userStatePath],
    async () =>
      existsSync(userStatePath) ? (await readUser()).pid : undefined,
  );
  targetFixture = await launchInBackground(
    targetDirectory,
    [targetStatePath],
    async () =>
      existsSync(targetStatePath) ? (await readTarget()).pid : undefined,
  );
  await writeFile(`${userStatePath}.cmd`, "activate-secondary\n");
  execFileSync("open", ["-b", userBundle]);
  await eventually(
    readUser,
    (state) => state.active && state.keyWindow === "User Secondary",
    "secondary user window active",
  );
  await writeFile(`${userStatePath}.cmd`, "fullscreen-secondary\n");
  const initialUser = await eventually(
    readUser,
    (state) =>
      state.active &&
      state.keyWindow === "User Secondary" &&
      state.secondaryFullScreen,
    "secondary user window full-screen",
  );
  pointerBefore = initialUser.hardwarePointer;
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
        MACOS_COMPUTER_USE_OPERATOR_CONTROL_FILE: operatorPath,
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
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
    "foreground drag host readiness",
  );
  await client.connect(transport);

  const observe = async (): Promise<Observation> => {
    const result = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: targetBundle, limit: 100, max_depth: 12 },
      },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return rustObservation<Observation>(result);
  };
  const path = (observation: Observation, count = 5): Point[] => {
    const frame = observation.elements.find(
      (element) => element.identifier === "rust.drag.pad",
    )?.frame;
    assert.ok(frame, JSON.stringify(observation.elements));
    if (count === 20)
      return Array.from({ length: 20 }, (_, index) => ({
        x: frame.x + 30 + (index % 2) * (frame.width - 60),
        y: frame.y + 30 + (index / 2) * 5,
      }));
    return [
      { x: frame.x + 20, y: frame.y + 20 },
      { x: frame.x + frame.width - 20, y: frame.y + 20 },
      { x: frame.x + frame.width - 20, y: frame.y + frame.height - 20 },
      { x: frame.x + 20, y: frame.y + frame.height - 20 },
      { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 },
    ];
  };
  const clear = async () => {
    const generation = (await readTarget()).clearGeneration;
    await writeFile(`${targetStatePath}.cmd`, "clear\n");
    await eventually(
      readTarget,
      (state) =>
        state.clearGeneration > generation && state.events.length === 0,
      "clear foreground drag events",
    );
  };
  const drag = (
    observationId: string,
    points: Point[],
    signal?: AbortSignal,
    pointerRoute?: string,
  ) =>
    client.callTool(
      {
        name: "mcu_rust_drag",
        arguments: {
          observation_id: observationId,
          points,
          foreground: "lease",
          ...(pointerRoute ? { pointer_route: pointerRoute } : {}),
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
      `operator ${String(value.action)}`,
    );
  };
  const status = async (): Promise<OperatorStatus> => {
    const result = await client.callTool(
      { name: "mcu_rust_operator_status", arguments: {} },
      { timeout: 30_000 },
    );
    return JSON.parse(resultText(result)) as OperatorStatus;
  };
  const restored = async (label: string) => {
    const user = await eventually(
      readUser,
      (state) =>
        state.active &&
        state.keyWindow === "User Secondary" &&
        state.secondaryFullScreen &&
        distance(state.hardwarePointer, pointerBefore) <= 1,
      label,
    );
    await eventually(
      async () => frontmostApp(),
      (front) => front.pid === userFixture?.pid,
      `${label} front process`,
    );
    return user;
  };

  // The fixture's full-screen flag need not mean the Space transition has ended. An observation
  // taken mid-transition carries geometry that later changes, so wait on passive reads only.
  await eventually(
    () => readForegroundBaseline(socketPath, readUser),
    foregroundBaselineReady,
    "fixture and engine agree before the first drag observation",
  );
  const deniedObservation = await settledObservation(
    artifact,
    observe,
    500,
    10_000,
    "rust.drag.pad",
  );
  const denied = await drag(
    deniedObservation.observationId,
    path(deniedObservation),
  );
  const deniedText = resultText(denied);
  assert.equal(denied.isError, true, deniedText);
  assert.match(deniedText, /foreground_blocked_by_policy/);
  assert.deepEqual((await readTarget()).events, []);
  await restored("policy refusal restored user");

  await command({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 30,
  });
  await eventually(
    status,
    (value) => value.foregroundPolicy?.mode === "always",
    "always policy",
  );
  const dragged = await drag(
    deniedObservation.observationId,
    path(deniedObservation),
  );
  const draggedText = resultText(dragged);
  assert.equal(dragged.isError, false, draggedText);
  const dragResult = JSON.parse(draggedText) as DragResult;
  assert.equal(dragResult.pointerRoute?.route, "foreground_session");
  assert.equal(dragResult.pointerRoute?.hardwarePointerMoved, true);
  assert.equal(dragResult.pointerRoute?.pointerRestored, true);
  assert.equal(dragResult.pointerRoute?.buttonReleased, true);
  assert.equal(dragResult.foregroundLease?.previousPid, userFixture.pid);
  assert.equal(dragResult.foregroundLease?.keyWindowRestored, true);
  assert.equal(dragResult.drag?.dispatchedPoints, 40);
  const normalState = await eventually(
    readTarget,
    (state) => state.events.some((event) => event.kind === "drag_up"),
    "foreground drag up",
  );
  assert.ok(normalState.events.every((event) => event.active));
  assert.ok(
    normalState.events.every(
      (event) => distance(event.eventPoint, event.hardwarePointer) <= 1,
    ),
  );
  const normalRestored = await restored("foreground drag restored user");
  records.push({ deniedText, dragResult, normalState, normalRestored });

  await clear();
  const invalidObservation = await observe();
  const invalid = await drag(
    invalidObservation.observationId,
    path(invalidObservation),
    undefined,
    "pid",
  );
  const invalidText = resultText(invalid);
  assert.equal(invalid.isError, true, invalidText);
  assert.match(invalidText, /invalid_input/);
  assert.deepEqual((await readTarget()).events, []);

  const abnormal = async (mode: "cancel" | "pause") => {
    await clear();
    const observation = await observe();
    const points = path(observation, 20);
    if (mode === "cancel") {
      const controller = new AbortController();
      const pending = drag(
        observation.observationId,
        points,
        controller.signal,
      ).then(
        () => "unexpected success",
        (error: unknown) => String(error),
      );
      await eventually(
        readTarget,
        (state) => state.events.some((event) => event.kind === "drag_move"),
        "cancel move",
      );
      controller.abort();
      assert.match(await pending, /abort|cancel/i);
      // The client stops waiting at once; the engine still finishes the cancelled drag's
      // release and restoration under the input lock. Wait (passively) until it has.
      await cancelledActionSettled(
        async () =>
          (await status()).focusGuard?.targets.find(
            (row) => row.pid === targetFixture?.pid,
          )?.inFlight ?? 0,
        "cancelled drag finished restoring",
      );
    } else {
      const pending = drag(observation.observationId, points);
      await eventually(
        readTarget,
        (state) => state.events.some((event) => event.kind === "drag_move"),
        "pause move",
      ).catch(async (error: unknown) => {
        // No input reached the fixture: report what the drag itself answered.
        const answered = await Promise.race([
          pending.then(resultText),
          Bun.sleep(5_000).then(() => "no reply within 5 s"),
        ]);
        throw new Error(`${String(error)}; drag answered: ${answered}`);
      });
      await command({ action: "pause" });
      const refused = await pending;
      assert.equal(refused.isError, true, resultText(refused));
      await command({ action: "resume" });
      await eventually(
        status,
        (value) => value.paused === false,
        "resumed after drag",
      );
    }
    const released = await eventually(
      readTarget,
      (state) => state.events.some((event) => event.kind === "drag_up"),
      `${mode} release`,
    );
    assert.equal(
      released.events.filter((event) => event.kind === "drag_down").length,
      1,
    );
    assert.equal(
      released.events.filter((event) => event.kind === "drag_up").length,
      1,
    );
    assert.ok(
      released.events.every(
        (event) => distance(event.eventPoint, event.hardwarePointer) <= 1,
      ),
    );
    const user = await restored(`${mode} drag restored user`);
    records.push({ mode, released, user });
  };
  await abnormal("cancel");
  await abnormal("pause");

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
        () => rejectExit(new Error("drag foreground host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
} finally {
  await client.close().catch(() => {});
  if (app && app.exitCode === null) app.kill("SIGTERM");
  targetFixture?.kill();
  userFixture?.kill();
  await Promise.race([
    Promise.all([
      targetFixture?.exited ?? Promise.resolve(),
      userFixture?.exited ?? Promise.resolve(),
    ]),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  if (originalFront.bundleId)
    execFileSync("open", ["-b", originalFront.bundleId]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify({ outcome: "passed", originalFront, records, hostExit }, null, 2)}\n`,
);
console.log(`rust drag foreground passed: ${artifact}`);
