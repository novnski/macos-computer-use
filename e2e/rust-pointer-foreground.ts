// Foreground pointer lease: exact cursor and full-screen user-window restoration.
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
import {
  assertOnePress,
  cancelledActionSettled,
  compileForegroundFixtures,
  fixtureInfoPlist,
  holdReached,
  quietObservation,
} from "./rust-pointer-foreground-holds.js";
import {
  childExit,
  distance,
  eventually,
  foregroundBaselineReady,
  processEnv,
  readForegroundBaseline,
  restoredUserState,
  resultText,
  saveInitialClickEvidence,
  sendOperatorCommand,
  settledObservation,
} from "./rust-pointer-foreground-support.js";
import type {
  Observation,
  OperatorStatus,
  Point,
  PointerResult,
  TargetState,
  UserState,
} from "./rust-pointer-foreground-types.js";
import { prepareSessionInputProbe } from "./session-input-probe.js";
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
compileForegroundFixtures(root, userBinary, targetBinary, injector);
await writeFile(
  resolve(userDirectory, "Contents/Info.plist"),
  fixtureInfoPlist(userBundle, "User Fixture", "user-fixture"),
);
await writeFile(
  resolve(targetDirectory, "Contents/Info.plist"),
  fixtureInfoPlist(targetBundle, "Pointer Fixture", "pointer-fixture"),
);
signForTests(userDirectory);
signForTests(targetDirectory);

const readUser = async (): Promise<UserState> =>
  JSON.parse(await readFile(userStatePath, "utf8"));
const readTarget = async (): Promise<TargetState> =>
  JSON.parse(await readFile(targetStatePath, "utf8"));
const originalFront = frontmostApp();
let userFixture: BackgroundApp | undefined;
let targetFixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let finishSessionInputProbe: (() => Promise<void>) | undefined;
let appStderr = "";
let serverStderr = "";
let hostExit: number | null = null;
let pointerBefore!: Point;
const client = new Client({ name: "rust-ptr-fg", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "ptr-fg-session",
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
      state.secondaryWindowId > 0 &&
      state.keyWindowId === state.secondaryWindowId &&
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
  const command = (value: Record<string, unknown>) =>
    sendOperatorCommand(operatorTemp, operatorPath, value);
  const operatorStatus = async (): Promise<OperatorStatus> => {
    const result = await client.callTool(
      { name: "mcu_rust_operator_status", arguments: {} },
      { timeout: 30_000 },
    );
    const text = resultText(result);
    assert.equal(result.isError, false, text);
    return JSON.parse(text) as OperatorStatus;
  };
  const restored = (label: string) =>
    restoredUserState(label, readUser, pointerBefore, () => userFixture?.pid);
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
  const held = (hold: ReturnType<typeof click>, type: string, label: string) =>
    holdReached(
      hold,
      readTarget,
      (state) => ownEvents(state).some((event) => event.type === type),
      label,
    );
  const targetInFlight = async () =>
    (await operatorStatus()).focusGuard?.targets.find(
      (row) => row.pid === targetFixture?.pid,
    )?.inFlight ?? 0;

  // The fixture's full-screen flag need not mean the Space transition has ended.
  await eventually(
    () => readForegroundBaseline(socketPath, readUser),
    foregroundBaselineReady,
    "fixture and engine agree before the first observation",
  );
  const deniedObservation = await settledObservation(artifact, observe);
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
  const sessionProbe = await prepareSessionInputProbe({
    root,
    artifact,
    label: "pointer",
    workerPid: app.pid,
    targetFixturePid: targetFixture.pid,
    previousFixturePid: userFixture.pid,
  });
  finishSessionInputProbe = sessionProbe.finish;
  // Wait only on passive reads; the foreground action below is sent exactly once.
  const baseline = await eventually(
    () => readForegroundBaseline(socketPath, readUser),
    foregroundBaselineReady,
    "fixture and engine agree on the full-screen key window",
  );
  const clicked = await sessionProbe.run(() =>
    client.callTool(
      {
        name: "mcu_rust_click",
        arguments: {
          observation_id: deniedObservation.observationId,
          element_id: deniedTarget.id,
          foreground: "lease",
        },
      },
      { timeout: 30_000 },
    ),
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
  // Preserve actual delivery and immediate restoration state even if the following assertion fails.
  await saveInitialClickEvidence(
    artifact,
    initialUser,
    baseline,
    clickedResult,
    clickEvents,
    readUser,
    readTarget,
  );
  assert.equal(
    clickedResult.foregroundLease?.previousKeyWindowId,
    baseline.fixture.secondaryWindowId,
    "the lease captured the observed full-screen secondary window",
  );
  assert.equal(
    clickedResult.foregroundLease?.keyWindowRestored,
    true,
    JSON.stringify(clickedResult.foregroundLease),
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
  );
  await held(
    cancelled,
    "left_down",
    "cancelled foreground hold reached target",
  );
  // The settle wait below proves nothing unless this read can see the running hold.
  assert.ok((await targetInFlight()) > 0, "engine reports the running hold");
  controller.abort();
  const cancellationError = await cancelled.then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  assert.match(cancellationError, /abort|cancel/i);
  await eventually(
    readTarget,
    (state) => ownEvents(state).some((event) => event.type === "left_up"),
    "cancelled foreground hold released",
  );
  const cancelSettle = await cancelledActionSettled(
    targetInFlight,
    "cancelled hold finished restoring",
  );
  await restored("cancelled hold restored user state");
  assertOnePress(ownEvents(await readTarget()));
  records.push({ invalidText, cancellationError, cancelSettle });

  await clear();
  const pauseLook = await quietObservation(observe);
  const pauseObservation = pauseLook.observation;
  const pauseTarget = target(pauseObservation);
  const pausedHold = click(pauseObservation, pauseTarget.id);
  await held(pausedHold, "left_down", "paused foreground hold reached target");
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
  assertOnePress(ownEvents(await readTarget()));
  await command({ action: "resume" });
  await eventually(
    operatorStatus,
    (status) => !status.paused,
    "operator resumed",
  );
  records.push({ pauseText, pauseUnsettledLooks: pauseLook.unsettled });

  await clear();
  await Bun.sleep(900);
  const interventionObservation = await observe();
  const interventionTarget = target(interventionObservation);
  const frame = interventionTarget.frame;
  assert.ok(frame);
  const interruptedHold = click(interventionObservation, interventionTarget.id);
  await held(
    interruptedHold,
    "left_down",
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
  assertOnePress(ownEvents(await readTarget()));
  records.push({ interventionText });

  await clear();
  await Bun.sleep(900);
  const exitObservation = await observe();
  const exitTarget = target(exitObservation);
  const exitingHold = click(exitObservation, exitTarget.id, undefined, "right");
  await held(
    exitingHold,
    "right_down",
    "target-exit foreground hold reached target",
  );
  targetFixture.kill();
  await targetFixture.exited;
  const exited = await exitingHold;
  const exitText = resultText(exited);
  assert.equal(exited.isError, true, exitText);
  assert.match(exitText, /app_terminated|foreground_changed/);
  assert.match(exitText, /do not replay/);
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
  // A failed run keeps the receipts gathered so far; result.json exists only after a pass.
  await writeFile(
    resolve(artifact, "records.json"),
    `${JSON.stringify(records)}\n`,
  ).catch(() => {});
  await finishSessionInputProbe?.();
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
