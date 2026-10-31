// RM-039B physical-action successor gate. The native fixtures report the interval after one
// delivered down/up and before a delayed AX change, so cancellation and intervention land in
// the successor read rather than in the physical hold. Run through scripts/vm-e2e.ts only.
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
  type ActionResult,
  assertPointerReplayQuiet,
  describeSuccessorRows,
  eventually,
  type KeyState,
  keyDelivery,
  type Observation,
  observeWhenAvailable,
  type PointerState,
  prepareSettlementBinaries,
  processEnv,
  requireUnchangedNoAuthority,
  resultText,
  statusText,
  type ToolResponse,
  type TraceEvent,
} from "./rust-action-settle-helpers.js";
import { keyBundle, pointerBundle } from "./rust-action-settle-support.js";
import {
  migrationProbeEnvironment,
  privateEngineEnvironment,
} from "./rust-environment.js";
import { rustObservation } from "./rust-observation-result.js";

const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-action-settle-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const appTracePath = resolve(privateDirectory, "app-trace.jsonl");
const keyStatePath = resolve(privateDirectory, "key-state.json");
const pointerStatePath = resolve(privateDirectory, "pointer-state.json");

const keyDirectory = resolve(artifact, "Rust Key Settle Fixture.app");
const pointerDirectory = resolve(artifact, "Rust Pointer Settle Fixture.app");
const injector = resolve(artifact, "external-input");

const readKey = async (): Promise<KeyState> =>
  JSON.parse(await readFile(keyStatePath, "utf8"));
const readPointer = async (): Promise<PointerState> =>
  JSON.parse(await readFile(pointerStatePath, "utf8"));

await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
await chmod(privateDirectory, 0o700);
await prepareSettlementBinaries({
  root,
  keyDirectory,
  keyBundle,
  pointerDirectory,
  pointerBundle,
  injector,
});

const userFront = frontmostApp();
const client = new Client({ name: "rust-action-settle-e2e", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "action-settle-session",
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_RUN_ID: "rust-action-settle-e2e",
    MACOS_COMPUTER_USE_SUITE: "rust-action-settle",
    MACOS_COMPUTER_USE_TASK_ID: "physical-successor-settlement",
    MACOS_COMPUTER_USE_EPISODE_ID: "single",
  }),
  stderr: "pipe",
});
let keyFixture: BackgroundApp | undefined;
let pointerFixture: BackgroundApp | undefined;
let host: ChildProcessWithoutNullStreams | undefined;
let hostStderr = "";
let serverStderr = "";
const scenarios: Record<string, unknown>[] = [];
let firstKeySuccessorRows: ReturnType<typeof describeSuccessorRows> | undefined;
let failure: unknown;
try {
  keyFixture = await launchInBackground(
    keyDirectory,
    [keyStatePath, "--settlement-fixture"],
    async () => (existsSync(keyStatePath) ? (await readKey()).pid : undefined),
  );
  pointerFixture = await launchInBackground(
    pointerDirectory,
    [pointerStatePath, "--settlement-fixture"],
    async () =>
      existsSync(pointerStatePath) ? (await readPointer()).pid : undefined,
  );
  host = spawn(resolve(root, "dist/mcu-app"), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_TRACE_FILE: appTracePath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  host.stderr.on("data", (chunk) => {
    hostStderr += String(chunk);
  });
  transport.stderr?.on("data", (chunk) => {
    serverStderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "engine host readiness",
  );
  await client.connect(transport);
  assert.ok(host.pid && keyFixture.pid && pointerFixture.pid);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground",
  );

  const observe = async (bundleId: string): Promise<Observation> => {
    const response = await client.callTool(
      {
        name: "mcu_rust_observe",
        arguments: { app: bundleId, limit: 80, max_depth: 10 },
      },
      { timeout: 30_000 },
    );
    if (response.isError) throw new Error(resultText(response));
    return rustObservation<Observation>(response);
  };
  const key = (observationId: string, signal?: AbortSignal, name = "escape") =>
    client.callTool(
      {
        name: "mcu_rust_press_key",
        arguments: { observation_id: observationId, key: name },
      },
      { timeout: 30_000, signal },
    );
  const click = (observationId: string, elementId: string) =>
    client.callTool(
      {
        name: "mcu_rust_click",
        arguments: {
          observation_id: observationId,
          element_id: elementId,
          pointer_route: "pid",
        },
      },
      { timeout: 30_000 },
    );
  const requireSuccess = (response: ToolResponse): ActionResult => {
    const text = resultText(response);
    assert.equal(response.isError, false, text);
    const result = JSON.parse(text) as ActionResult;
    assert.equal(result.dispatched, true);
    assert.equal(result.requiresObservation, false);
    assert.ok(result.observationId, text);
    return result;
  };
  const requireSettled = (
    result: ActionResult,
    identifier: string,
    generation: number,
  ) => {
    assert.equal(result.effect?.kind, "changed");
    assert.equal(result.effect?.settled, true);
    assert.ok(
      (result.effect?.settleMs ?? 0) >= 500,
      JSON.stringify(result.effect),
    );
    assert.equal(
      statusText(result.elements, identifier),
      `Settled: ${generation}`,
    );
  };
  const expectStaleKey = async (observationId: string) => {
    const replay = await key(observationId);
    assert.equal(replay.isError, true, resultText(replay));
    assert.match(resultText(replay), /stale_observation/);
    return resultText(replay);
  };

  // The first physical successor must contain the 600 ms native AX change.
  const initial = await observeWhenAvailable(
    () => observe(keyBundle),
    () => true,
    "key fixture bundle discovery",
  );
  assert.equal(
    statusText(initial.elements, "rust.key.settlement"),
    "Settled: 0",
  );
  const successfulKey = requireSuccess(await key(initial.observationId));
  firstKeySuccessorRows = describeSuccessorRows(
    initial.elements,
    successfulKey.elements ?? [],
    successfulKey.effect,
  );
  requireSettled(successfulKey, "rust.key.settlement", 1);
  const keySuccessState = await eventually(
    readKey,
    (state) => state.settledGeneration === 1,
    "first native key settlement",
  );
  assert.deepEqual(keyDelivery(keySuccessState.events), ["key_down", "key_up"]);
  const keyReplay = await expectStaleKey(initial.observationId);
  scenarios.push({
    scenario: "key_delayed_success",
    effect: successfulKey.effect,
    keyReplay,
    delivery: keyDelivery(keySuccessState.events),
  });

  // The fixture's pending marker is written after keyUp, with the AX text still unchanged.
  const cancelObservation = await observe(keyBundle);
  const cancelController = new AbortController();
  let cancelFinished = false;
  const cancelled = key(
    cancelObservation.observationId,
    cancelController.signal,
  )
    .then(
      () => "unexpected success",
      (error: unknown) => String(error),
    )
    .finally(() => {
      cancelFinished = true;
    });
  const cancelPending = await eventually(
    readKey,
    (state) => state.pendingGeneration === 2 && state.settledGeneration === 1,
    "key cancellation settlement window",
  );
  assert.equal(
    cancelFinished,
    false,
    "key call returned before delayed successor settled",
  );
  assert.deepEqual(keyDelivery(cancelPending.events), [
    "key_down",
    "key_up",
    "key_down",
    "key_up",
  ]);
  cancelController.abort();
  const cancelError = await cancelled;
  assert.match(cancelError, /abort|cancel/i);
  await eventually(
    readKey,
    (state) => state.settledGeneration === 2,
    "cancelled fixture delay completed",
  );
  const cancelReplay = await expectStaleKey(cancelObservation.observationId);
  const afterCancel = await observe(keyBundle);
  const cancelRecovery = requireUnchangedNoAuthority(
    await key(afterCancel.observationId, undefined, "down"),
  );
  const cancelRecoveryState = await eventually(
    readKey,
    (state) => state.events.length === 6,
    "fresh key after cancellation",
  );
  assert.deepEqual(
    cancelRecoveryState.events
      .slice(4)
      .map((event) => [event.kind, event.keyCode]),
    [
      ["key_down", 125],
      ["key_up", 125],
    ],
  );
  scenarios.push({
    scenario: "key_cancel_during_settlement",
    cancelError,
    cancelReplay,
    pending: [cancelPending.pendingGeneration, cancelPending.settledGeneration],
    recoveryDispatched: cancelRecovery.dispatched,
    delivery: keyDelivery(cancelRecoveryState.events),
  });

  // An OS-delivered external event interrupts the successor read after the key was released.
  const interventionObservation = await observe(keyBundle);
  let interventionFinished = false;
  const interrupted = key(interventionObservation.observationId).finally(() => {
    interventionFinished = true;
  });
  const interventionPending = await eventually(
    readKey,
    (state) => state.pendingGeneration === 3 && state.settledGeneration === 2,
    "key intervention settlement window",
  );
  assert.equal(
    interventionFinished,
    false,
    "key call returned before intervention",
  );
  const beforeInterventionDelivery = keyDelivery(interventionPending.events);
  assert.deepEqual(beforeInterventionDelivery, [
    "key_down",
    "key_up",
    "key_down",
    "key_up",
    "key_down",
    "key_up",
  ]);
  execFileSync(injector, [String(keyFixture.pid)]);
  const interventionResponse = await interrupted;
  const interventionText = resultText(interventionResponse);
  assert.equal(interventionResponse.isError, true, interventionText);
  assert.match(
    interventionText,
    /^rust_press_key_failed: successor_interrupted:/,
  );
  assert.match(interventionText, /user_interaction_active/);
  assert.match(interventionText, /do not replay/);
  const externalObserved = await eventually(
    () => observe(keyBundle),
    (observation) =>
      observation.intervention.lastSource === "external_process" &&
      observation.intervention.generation !==
        interventionObservation.intervention.generation,
    "external-process generation after successor interruption",
  );
  assert.equal(externalObserved.intervention.lastSource, "external_process");
  assert.notEqual(
    externalObserved.intervention.generation,
    interventionObservation.intervention.generation,
  );
  await eventually(
    readKey,
    (state) => state.settledGeneration === 3,
    "interrupted fixture delay completed",
  );
  const interventionReplay = await expectStaleKey(
    interventionObservation.observationId,
  );
  const afterIntervention = await eventually(
    () => observe(keyBundle),
    (observation) =>
      observation.intervention.available &&
      !observation.intervention.requiresRequery,
    "fresh observation after external intervention",
  );
  const interventionRecovery = requireUnchangedNoAuthority(
    await key(afterIntervention.observationId, undefined, "down"),
  );
  const interventionRecoveryState = await eventually(
    readKey,
    (state) => state.events.length === 10,
    "fresh key after intervention",
  );
  assert.deepEqual(
    interventionRecoveryState.events
      .slice(8)
      .map((event) => [event.kind, event.keyCode]),
    [
      ["key_down", 125],
      ["key_up", 125],
    ],
  );
  scenarios.push({
    scenario: "key_intervention_during_settlement",
    interventionText,
    interventionReplay,
    interventionGeneration: {
      before: interventionObservation.intervention.generation,
      after: externalObserved.intervention.generation,
      lastSource: externalObserved.intervention.lastSource,
      requiresRequery: externalObserved.intervention.requiresRequery,
    },
    pending: [
      interventionPending.pendingGeneration,
      interventionPending.settledGeneration,
    ],
    recoveryDispatched: interventionRecovery.dispatched,
    delivery: keyDelivery(interventionRecoveryState.events),
  });

  // The same delayed-successor contract must be active on a real PID-routed pointer click.
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before pointer click",
  );
  const pointerObservation = await observeWhenAvailable(
    () => observe(pointerBundle),
    (observation) =>
      observation.intervention.available &&
      !observation.intervention.requiresRequery,
    "pointer observation after key intervention",
  );
  assert.equal(
    statusText(pointerObservation.elements, "rust.pointer.settlement"),
    "Settled: 0",
  );
  const pointerTarget = pointerObservation.elements.find(
    (element) => element.identifier === "rust.pointer.target",
  );
  assert.ok(pointerTarget, "observed pointer target");
  const pointerResult = requireSuccess(
    await click(pointerObservation.observationId, pointerTarget.id),
  );
  requireSettled(pointerResult, "rust.pointer.settlement", 1);
  const pointerState = await eventually(
    readPointer,
    (state) => state.settledGeneration === 1,
    "native pointer settlement",
  );
  const ownPointerEvents = pointerState.events.filter(
    (event) => event.kind === "window_event" && event.sourcePid === host?.pid,
  );
  assert.deepEqual(
    ownPointerEvents.map((event) => event.type),
    ["left_down", "left_up"],
  );
  const pointerReplay = await click(
    pointerObservation.observationId,
    pointerTarget.id,
  );
  assert.equal(pointerReplay.isError, true, resultText(pointerReplay));
  assert.match(resultText(pointerReplay), /stale_observation/);
  const pointerQuietWindowMs = 250;
  const pointerAfterReplay = await assertPointerReplayQuiet(
    readPointer,
    host?.pid ?? -1,
    pointerQuietWindowMs,
  );
  const pointerAfterReplayDelivery = pointerAfterReplay.events.filter(
    (event) => event.kind === "window_event" && event.sourcePid === host?.pid,
  );
  scenarios.push({
    scenario: "pointer_click_delayed_success",
    effect: pointerResult.effect,
    pointerReplay: resultText(pointerReplay),
    delivery: pointerAfterReplayDelivery.map((event) => event.type),
    generationsAfterReplay: [
      pointerAfterReplay.pendingGeneration,
      pointerAfterReplay.settledGeneration,
    ],
    replayQuietWindowMs: pointerQuietWindowMs,
  });

  assert.equal((await readKey()).active, false);
  assert.equal(pointerState.active, false);
  assertUserFocusKept(userFront, "Rust action settlement");
  assert.equal(hostStderr, "");
  assert.equal(serverStderr, "");
} catch (error) {
  failure = error;
} finally {
  await client.close().catch(() => {});
  if (host && host.exitCode === null) {
    await writeFile(stopPath, "stop\n").catch(() => {});
    await eventually(
      async () => host?.exitCode,
      (code) => code !== null,
      "engine host exit",
      5_000,
    ).catch(() => host?.kill("SIGTERM"));
  }
  keyFixture?.kill();
  pointerFixture?.kill();
  await Promise.all([
    keyFixture?.exited ?? Promise.resolve(),
    pointerFixture?.exited ?? Promise.resolve(),
  ]);
  if (userFront.bundleId) execFileSync("open", ["-b", userFront.bundleId]);
}

if (failure === undefined && host?.exitCode !== 0) {
  failure = new Error(`engine host exit: ${String(host?.exitCode)}`);
}
if (failure === undefined && existsSync(socketPath)) {
  failure = new Error("engine host left its socket behind");
}

let appTraceEvents = 0;
let cancellationTrace:
  | {
      requestOrdinal: number;
      traceId: string;
      spanId: string;
      outcome: string | undefined;
      errorCode: string | undefined;
      durationMs: number | undefined;
    }
  | undefined;
try {
  // Engine telemetry flushes when the host exits. The suite makes exactly eight key requests:
  // success, stale replay, *cancelled successor*, stale replay, recovery, intervention, stale
  // replay, recovery. Pair the third start/end by IDs to prove its app-side terminal outcome.
  const traceText = await readFile(appTracePath, "utf8").catch(() => "");
  const trace = traceText
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
  appTraceEvents = trace.length;
  if (failure === undefined) {
    const keyStarts = trace.filter(
      (event) =>
        event.event === "span_start" &&
        event.fields?.operation === "engine.press_key",
    );
    assert.equal(keyStarts.length, 8, "one engine span per key request");
    const cancelledStart = keyStarts[2];
    assert.ok(cancelledStart?.traceId && cancelledStart.spanId);
    const cancelledEnds = trace.filter(
      (event) =>
        event.event === "span_end" &&
        event.fields?.operation === "engine.press_key" &&
        event.traceId === cancelledStart.traceId &&
        event.spanId === cancelledStart.spanId,
    );
    assert.equal(
      cancelledEnds.length,
      1,
      "cancelled request has one engine terminal event",
    );
    const cancelledEnd = cancelledEnds[0];
    cancellationTrace = {
      requestOrdinal: 3,
      traceId: cancelledStart.traceId,
      spanId: cancelledStart.spanId,
      outcome: cancelledEnd?.fields?.outcome,
      errorCode: cancelledEnd?.fields?.errorCode,
      durationMs: cancelledEnd?.fields?.durationMs,
    };
    assert.equal(cancellationTrace.outcome, "unknown");
    assert.equal(
      cancellationTrace.errorCode,
      "dispatched_action_outcome_unknown",
      "the app classified cancellation after delivery without reporting success",
    );
  }
} catch (error) {
  if (failure === undefined) failure = error;
}

await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: failure === undefined ? "passed" : "failed",
      failure: failure === undefined ? undefined : String(failure),
      scenarios,
      firstKeySuccessorRows,
      cancellationTrace,
      appTraceEvents,
      appTraceFile: "private/app-trace.jsonl",
      keyState: existsSync(keyStatePath) ? await readKey() : undefined,
      pointerState: existsSync(pointerStatePath)
        ? await readPointer()
        : undefined,
      hostExit: host?.exitCode,
      socketRemoved: !existsSync(socketPath),
      userFront,
    },
    null,
    2,
  )}\n`,
);
if (failure !== undefined) throw failure;
console.log(`rust action settle passed: ${artifact}`);
