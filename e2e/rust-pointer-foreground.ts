// Foreground pointer lease: exact cursor and full-screen user-window restoration.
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
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-ptr-fg-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const userStatePath = resolve(privateDirectory, "user.json");
const targetStatePath = resolve(privateDirectory, "target.json");
const userDirectory = resolve(artifact, "User Fixture.app");
const targetDirectory = resolve(artifact, "Pointer Fixture.app");
const userBinary = resolve(userDirectory, "Contents/MacOS/user-fixture");
const targetBinary = resolve(targetDirectory, "Contents/MacOS/pointer-fixture");
const injector = resolve(artifact, "external-input");
const userBundle = "dev.novnski.macos-computer-use.fixture.ptr-user";
const targetBundle = "dev.novnski.macos-computer-use.fixture.ptr-fg";
await mkdir(resolve(userDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(resolve(targetDirectory, "Contents/MacOS"), { recursive: true });
await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
for (const [source, output] of [
  ["e2e/RustUserWindowFixture.swift", userBinary],
  ["e2e/RustPointerFixture.swift", targetBinary],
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
execFileSync("xcrun", ["swiftc", "e2e/ExternalInput.swift", "-o", injector], {
  cwd: root,
  stdio: "inherit",
});
await writeFile(
  resolve(userDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${userBundle}</string><key>CFBundleName</key><string>User Fixture</string><key>CFBundleExecutable</key><string>user-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
await writeFile(
  resolve(targetDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${targetBundle}</string><key>CFBundleName</key><string>Pointer Fixture</string><key>CFBundleExecutable</key><string>pointer-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(userDirectory);
signForTests(targetDirectory);

type Point = { x: number; y: number };
type UserState = {
  pid: number;
  active: boolean;
  keyWindow: string;
  secondaryFullScreen: boolean;
  hardwarePointer: Point;
};
type PointerEvent = {
  kind: string;
  type?: string;
  sourcePid?: number;
  active?: boolean;
  hardwarePointer?: Point;
};
type TargetState = {
  pid: number;
  active: boolean;
  events: PointerEvent[];
  clearGeneration: number;
  hardwarePointer: Point;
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
  pointerRoute?: {
    route: string;
    hardwarePointerMoved: boolean;
    syntheticFocus: boolean;
    previousPointer?: Point;
    pointerRestored?: boolean;
  };
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    restored: boolean;
    previousWindowCaptured: boolean;
    keyWindowRestored?: boolean;
  };
};
type OperatorStatus = {
  paused: boolean;
  foregroundPolicy?: { mode?: string };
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

const originalFront = frontmostApp();
let userFixture: BackgroundApp | undefined;
let targetFixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
let pointerBefore!: Point;
const client = new Client({ name: "rust-ptr-fg", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: {
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "ptr-fg-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  },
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
    "foreground-pointer host readiness",
  );
  await client.connect(transport);
  assert.ok(app.pid);

  const observe = async (): Promise<Observation> => {
    const result = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: targetBundle, limit: 80, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return JSON.parse(text) as Observation;
  };
  const target = (observation: Observation) => {
    const element = observation.elements.find(
      (candidate) => candidate.identifier === "rust.pointer.target",
    );
    assert.ok(element?.frame, JSON.stringify(observation.elements));
    return element;
  };
  const clear = async () => {
    const generation = (await readTarget()).clearGeneration;
    await writeFile(`${targetStatePath}.cmd`, "clear\n");
    await eventually(
      readTarget,
      (state) =>
        state.clearGeneration > generation && state.events.length === 0,
      "clear pointer events",
    );
  };
  const ownEvents = (state: TargetState) =>
    state.events.filter(
      (event) => event.kind === "window_event" && event.sourcePid === app?.pid,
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
  const click = (
    observation: Observation,
    elementId: string,
    signal?: AbortSignal,
    button = "left",
    pointerRoute?: string,
  ) =>
    client.callTool(
      {
        name: "mcu_rust_click",
        arguments: {
          observation_id: observation.observationId,
          element_id: elementId,
          foreground: "lease",
          button,
          duration_ms: 5_000,
          ...(pointerRoute ? { pointer_route: pointerRoute } : {}),
        },
      },
      { timeout: 30_000, signal },
    );

  const deniedObservation = await observe();
  const deniedTarget = target(deniedObservation);
  const denied = await client.callTool(
    {
      name: "mcu_rust_click",
      arguments: {
        observation_id: deniedObservation.observationId,
        element_id: deniedTarget.id,
        foreground: "lease",
      },
    },
    { timeout: 30_000 },
  );
  const deniedText = resultText(denied);
  assert.equal(denied.isError, true, deniedText);
  assert.match(deniedText, /foreground_blocked_by_policy/);
  assert.deepEqual((await readTarget()).events, []);
  await restored("policy refusal kept user state");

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
  const clicked = await client.callTool(
    {
      name: "mcu_rust_click",
      arguments: {
        observation_id: deniedObservation.observationId,
        element_id: deniedTarget.id,
        foreground: "lease",
      },
    },
    { timeout: 30_000 },
  );
  const clickedText = resultText(clicked);
  assert.equal(clicked.isError, false, clickedText);
  const clickedResult = JSON.parse(clickedText) as PointerResult;
  assert.equal(clickedResult.pointerRoute?.route, "foreground_session");
  assert.equal(clickedResult.pointerRoute?.hardwarePointerMoved, true);
  assert.equal(clickedResult.pointerRoute?.syntheticFocus, false);
  assert.ok(clickedResult.pointerRoute?.previousPointer);
  assert.equal(clickedResult.pointerRoute?.pointerRestored, true);
  assert.equal(clickedResult.foregroundLease?.targetPid, targetFixture.pid);
  assert.equal(clickedResult.foregroundLease?.previousPid, userFixture.pid);
  assert.equal(clickedResult.foregroundLease?.keyWindowRestored, true);
  const clickState = await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "foreground click reached target",
  );
  const clickEvents = ownEvents(clickState);
  assert.deepEqual(
    clickEvents.map((event) => event.type),
    ["left_down", "left_up"],
  );
  assert.ok(clickEvents.every((event) => event.active));
  assert.ok(
    clickEvents.every(
      (event) =>
        event.hardwarePointer &&
        distance(
          event.hardwarePointer,
          deniedTarget.frame
            ? {
                x: deniedTarget.frame.x + deniedTarget.frame.width / 2,
                y: deniedTarget.frame.y + deniedTarget.frame.height / 2,
              }
            : pointerBefore,
        ) <= 1,
    ),
  );
  const clickRestored = await restored("normal click restored user state");
  records.push({ deniedText, clickedResult, clickEvents, clickRestored });

  await clear();
  const moveObservation = await observe();
  const moveTarget = target(moveObservation);
  const moved = await client.callTool(
    {
      name: "mcu_rust_move",
      arguments: {
        observation_id: moveObservation.observationId,
        element_id: moveTarget.id,
        foreground: "lease",
        duration_ms: 200,
      },
    },
    { timeout: 30_000 },
  );
  const movedText = resultText(moved);
  assert.equal(moved.isError, false, movedText);
  const moveResult = JSON.parse(movedText) as PointerResult;
  assert.equal(moveResult.pointerRoute?.route, "foreground_session");
  assert.equal(moveResult.pointerRoute?.pointerRestored, true);
  const moveState = await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "moved"),
    "foreground move reached target",
  );
  assert.ok(ownEvents(moveState).every((event) => event.active));
  await restored("normal move restored user state");
  records.push({ moveResult, moveEvents: ownEvents(moveState) });

  await clear();
  const invalidObservation = await observe();
  const invalidTarget = target(invalidObservation);
  const invalid = await click(
    invalidObservation,
    invalidTarget.id,
    undefined,
    "left",
    "pid",
  );
  const invalidText = resultText(invalid);
  assert.equal(invalid.isError, true, invalidText);
  assert.match(invalidText, /invalid_input/);
  assert.deepEqual((await readTarget()).events, []);

  const controller = new AbortController();
  const cancelled = click(
    invalidObservation,
    invalidTarget.id,
    controller.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_down"),
    "cancelled foreground hold reached target",
  );
  controller.abort();
  const cancellationError = await cancelled;
  assert.match(cancellationError, /abort|cancel/i);
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "cancelled foreground hold released",
  );
  await restored("cancelled hold restored user state");
  records.push({ invalidText, cancellationError });

  await clear();
  const pauseObservation = await observe();
  const pauseTarget = target(pauseObservation);
  const pausedHold = click(pauseObservation, pauseTarget.id);
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_down"),
    "paused foreground hold reached target",
  );
  await command({ action: "pause" });
  const paused = await pausedHold;
  const pauseText = resultText(paused);
  assert.equal(paused.isError, true, pauseText);
  assert.match(pauseText, /foreground_lease_interrupted/);
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "paused foreground hold released",
  );
  await restored("paused hold restored user state");
  await command({ action: "resume" });
  await eventually(
    operatorStatus,
    (status) => !status.paused,
    "operator resumed",
  );
  records.push({ pauseText });

  await clear();
  await Bun.sleep(900);
  const interventionObservation = await observe();
  const interventionTarget = target(interventionObservation);
  const frame = interventionTarget.frame;
  assert.ok(frame);
  const interruptedHold = click(interventionObservation, interventionTarget.id);
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_down"),
    "interrupted foreground hold reached target",
  );
  execFileSync(injector, [
    String(targetFixture.pid),
    "click",
    String(frame.x + frame.width / 2),
    String(frame.y + frame.height / 2),
  ]);
  const interrupted = await interruptedHold;
  const interventionText = resultText(interrupted);
  assert.equal(interrupted.isError, true, interventionText);
  assert.match(interventionText, /user_interaction_active/);
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "interrupted foreground hold released",
  );
  await restored("interrupted hold restored user state");
  records.push({ interventionText });

  await clear();
  await Bun.sleep(900);
  const exitObservation = await observe();
  const exitTarget = target(exitObservation);
  const exitingHold = click(exitObservation, exitTarget.id, undefined, "right");
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "right_down"),
    "target-exit foreground hold reached target",
  );
  targetFixture.kill();
  await targetFixture.exited;
  const exited = await exitingHold;
  const exitText = resultText(exited);
  assert.equal(exited.isError, true, exitText);
  assert.match(exitText, /app_terminated/);
  const exitRestored = await restored("target-exit hold restored user state");
  records.push({ exitText, exitRestored });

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
        () => rejectExit(new Error("pointer-foreground host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await client.close().catch(() => {});
  if (app && app.exitCode === null) app.kill("SIGTERM");
  userFixture?.kill();
  targetFixture?.kill();
  await Promise.race([
    Promise.all([userFixture?.exited, targetFixture?.exited]),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
  if (originalFront.bundleId)
    execFileSync("open", ["-b", originalFront.bundleId]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      originalFront,
      pointerBefore,
      records,
      hostExit,
      socketRemoved: !existsSync(socketPath),
    },
    null,
    2,
  )}\n`,
);
console.log(`rust pointer foreground passed: ${artifact}`);
