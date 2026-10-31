// App-owned operator/session state E2E. MCP servers can read status and end only their own session;
// a migration-only file stands in for future GPUI Pause/Stop controls.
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
const artifact = resolve(root, `artifacts/rust-operator-state-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Batch Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
const targetKey = "dev.novnski.macos-computer-use.fixture.operator-state";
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
    "e2e/BatchFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${targetKey}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type OperatorStatus = {
  paused: boolean;
  stoppedAll: boolean;
  sessionId: string;
  activeSessions: number;
  targetStopped: boolean;
  stoppedTargets: { key: string; name: string; sessions: string[] }[];
  changeableBy: string;
};
type Observation = {
  observationId: string;
  elements: { id: string; identifier?: string }[];
};
type FixtureState = { pid: number; active: boolean; count: number };
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 5_000;
  let value = await read();
  while (Date.now() < deadline) {
    if (test(value)) return value;
    await Bun.sleep(20);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const makeTransport = (sessionId: string) =>
  new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_ENGINE_SESSION_ID: sessionId,
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(
        privateDirectory,
        `${sessionId}-trace.jsonl`,
      ),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-operator-state-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-operator-state",
      MACOS_COMPUTER_USE_TASK_ID: "shared-operator-state",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
const status = async (
  client: Client,
  target?: string,
): Promise<OperatorStatus> => {
  const result = await client.callTool(
    {
      name: "mcu_rust_operator_status",
      arguments: target ? { target_key: target } : {},
    },
    { timeout: 30_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  return JSON.parse(text) as OperatorStatus;
};
const turnEnded = async (client: Client): Promise<OperatorStatus> => {
  const result = await client.callTool(
    { name: "mcu_rust_turn_ended", arguments: {} },
    { timeout: 30_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  return JSON.parse(text) as OperatorStatus;
};
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
const observe = (client: Client) =>
  client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: targetKey, limit: 80, max_depth: 10 },
    },
    { timeout: 30_000 },
  );
const press = (client: Client, observation: Observation) => {
  const button = observation.elements.find(
    (element) => element.identifier === "batch.increment",
  );
  assert.ok(button, JSON.stringify(observation.elements));
  return client.callTool(
    {
      name: "mcu_rust_press",
      arguments: {
        observation_id: observation.observationId,
        element_id: button.id,
      },
    },
    { timeout: 30_000 },
  );
};
const resultText = (result: Awaited<ReturnType<typeof observe>>) =>
  result.content.find((item) => item.type === "text")?.text ?? "";
const command = async (value: Record<string, unknown>) => {
  await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    `operator command ${String(value.action)}`,
  );
};

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
const clientA = new Client({ name: "operator-a", version: "1" });
const clientB = new Client({ name: "operator-b", version: "1" });
const clientC = new Client({ name: "operator-c", version: "1" });
const transportA = makeTransport("session-a");
const transportB = makeTransport("session-b");
const transportC = makeTransport("session-c");
let serverStderr = "";
const records: { step: string; status: OperatorStatus }[] = [];
let hostExit: number | null = null;
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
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
        MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-operator-state-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-operator-state",
        MACOS_COMPUTER_USE_TASK_ID: "shared-operator-state",
        MACOS_COMPUTER_USE_EPISODE_ID: "single",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  app.stderr.on("data", (chunk) => {
    appStderr += String(chunk);
  });
  await eventually(
    async () => existsSync(readyPath) && existsSync(socketPath),
    Boolean,
    "operator host readiness",
  );
  for (const transport of [transportA, transportB, transportC]) {
    transport.stderr?.on("data", (chunk) => {
      serverStderr += String(chunk);
    });
  }
  await clientA.connect(transportA);
  await clientB.connect(transportB);
  const aInitial = await status(clientA, targetKey);
  const bInitial = await status(clientB, targetKey);
  assert.equal(aInitial.activeSessions, 1);
  assert.equal(bInitial.activeSessions, 2);
  records.push({ step: "two sessions", status: bInitial });
  const allowedObservationReply = await observe(clientA);
  const allowedObservationText = resultText(allowedObservationReply);
  assert.equal(allowedObservationReply.isError, false, allowedObservationText);
  const allowedObservation = rustObservation<Observation>(
    allowedObservationReply,
  );

  await command({ action: "pause" });
  const pausedA = await status(clientA, targetKey);
  const pausedB = await status(clientB, targetKey);
  assert.equal(pausedA.paused, true);
  assert.equal(pausedB.paused, true);
  assert.equal(pausedB.stoppedAll, false);
  const pausedObserve = await observe(clientA);
  assert.equal(pausedObserve.isError, true, resultText(pausedObserve));
  assert.match(resultText(pausedObserve), /operator_paused/);
  const pausedCapture = await clientA.callTool(
    { name: "mcu_rust_screenshot", arguments: { app: targetKey } },
    { timeout: 30_000 },
  );
  assert.equal(pausedCapture.isError, true, resultText(pausedCapture));
  assert.match(resultText(pausedCapture), /operator_paused/);
  const pausedPress = await press(clientA, allowedObservation);
  assert.equal(pausedPress.isError, true, resultText(pausedPress));
  assert.match(resultText(pausedPress), /operator_paused/);
  assert.equal((await readState()).count, 0);
  records.push({ step: "pause shared", status: pausedB });

  await command({ action: "resume" });
  assert.equal((await status(clientA, targetKey)).paused, false);
  const resumedPress = await press(clientA, allowedObservation);
  const resumedPressText = resultText(resumedPress);
  assert.equal(resumedPress.isError, false, resumedPressText);
  const resumedAction = JSON.parse(resumedPressText) as {
    observationId: string;
    elements: Observation["elements"];
  };
  await eventually(readState, (state) => state.count === 1, "resumed press");
  await command({
    action: "stop_target",
    key: targetKey,
    name: "Operator Target",
  });
  const stoppedA = await status(clientA, targetKey);
  const stoppedB = await status(clientB, targetKey);
  assert.equal(stoppedA.targetStopped, true);
  assert.equal(stoppedB.targetStopped, true);
  assert.deepEqual(stoppedB.stoppedTargets[0]?.sessions, [
    "session-a",
    "session-b",
  ]);
  records.push({
    step: "target stopped for current sessions",
    status: stoppedB,
  });
  const stoppedPress = await press(clientA, {
    observationId: resumedAction.observationId,
    elements: resumedAction.elements,
  });
  assert.equal(stoppedPress.isError, true, resultText(stoppedPress));
  assert.match(resultText(stoppedPress), /app_stopped_by_user/);
  assert.equal((await readState()).count, 1);
  for (const client of [clientA, clientB]) {
    const blocked = await observe(client);
    assert.equal(blocked.isError, true, resultText(blocked));
    assert.match(resultText(blocked), /app_stopped_by_user/);
  }

  await clientC.connect(transportC);
  const cAfterStop = await status(clientC, targetKey);
  assert.equal(cAfterStop.activeSessions, 3);
  assert.equal(
    cAfterStop.targetStopped,
    false,
    "later session is not retroactively stopped",
  );
  records.push({ step: "later session allowed", status: cAfterStop });
  const cObservationReply = await observe(clientC);
  const cObservationText = resultText(cObservationReply);
  assert.equal(cObservationReply.isError, false, cObservationText);
  const cObservation = rustObservation<Observation>(cObservationReply);
  const cPressed = await press(clientC, cObservation);
  const cPressedText = resultText(cPressed);
  assert.equal(cPressed.isError, false, cPressedText);
  const cAction = JSON.parse(cPressedText) as {
    observationId: string;
    elements: Observation["elements"];
  };
  await eventually(
    readState,
    (state) => state.count === 2,
    "later session press",
  );

  const endedA = await turnEnded(clientA);
  assert.equal(endedA.activeSessions, 2);
  const afterA = await status(clientB, targetKey);
  assert.deepEqual(afterA.stoppedTargets[0]?.sessions, ["session-b"]);
  const endedB = await turnEnded(clientB);
  assert.equal(endedB.activeSessions, 1);
  assert.deepEqual(endedB.stoppedTargets, []);
  records.push({ step: "turn end is session-scoped", status: endedB });

  await command({ action: "stop_all" });
  const stoppedAll = await status(clientC, targetKey);
  assert.equal(stoppedAll.paused, true);
  assert.equal(stoppedAll.stoppedAll, true);
  const stopAllPress = await press(clientC, {
    observationId: cAction.observationId,
    elements: cAction.elements,
  });
  assert.equal(stopAllPress.isError, true, resultText(stopAllPress));
  assert.match(resultText(stopAllPress), /operator_paused/);
  await command({ action: "resume" });
  const resumed = await status(clientC, targetKey);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.stoppedAll, false);
  const finalPress = await press(clientC, {
    observationId: cAction.observationId,
    elements: cAction.elements,
  });
  assert.equal(finalPress.isError, false, resultText(finalPress));
  await eventually(
    readState,
    (state) => state.count === 3,
    "post-stop-all press",
  );
  const endedC = await turnEnded(clientC);
  assert.equal(endedC.activeSessions, 0);
  records.push({ step: "stop all and cleanup", status: endedC });
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "app-owned operator state");

  await clientA.close();
  await clientB.close();
  await clientC.close();
  const exitPromise = childExit(app);
  await writeFile(stopPath, "stop\n");
  hostExit = await Promise.race([
    exitPromise,
    new Promise<never>((_, rejectExit) =>
      setTimeout(
        () => rejectExit(new Error("operator host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
} finally {
  await clientA.close().catch(() => {});
  await clientB.close().catch(() => {});
  await clientC.close().catch(() => {});
  if (app && app.exitCode === null) {
    await writeFile(stopPath, "stop\n").catch(() => {});
    await Promise.race([
      childExit(app),
      new Promise((resolveWait) => setTimeout(resolveWait, 1_000)),
    ]);
    if (app.exitCode === null) app.kill("SIGTERM");
  }
  fixture?.kill();
  await Promise.race([
    fixture?.exited ?? Promise.resolve(),
    new Promise((resolveWait) => setTimeout(resolveWait, 5_000)),
  ]);
}

assert.equal(appStderr, "");
assert.equal(serverStderr, "");
const trace = (await readFile(appTrace, "utf8"))
  .trim()
  .split("\n")
  .map(
    (line) =>
      JSON.parse(line) as {
        event: string;
        fields?: {
          operation?: string;
          outcome?: string;
          elements?: number;
          pixels?: number;
          pngBytes?: number;
          successorElements?: number;
        };
      },
  );
assert.ok(
  trace.some((event) => event.fields?.operation === "engine.operator_status"),
);
assert.ok(
  trace.some((event) => event.fields?.operation === "engine.turn_ended"),
);
const refusedNative = trace.filter(
  (event) =>
    event.event === "span_end" &&
    event.fields?.outcome === "refused" &&
    ["engine.observe", "engine.capture", "engine.press"].includes(
      event.fields.operation ?? "",
    ),
);
assert.ok(refusedNative.length >= 6);
assert.ok(
  refusedNative.every(
    (event) =>
      event.fields?.elements === undefined &&
      event.fields?.pixels === undefined &&
      event.fields?.pngBytes === undefined &&
      event.fields?.successorElements === undefined,
  ),
  "operator refusals expose no native content counts",
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      hostExit,
      records,
      refusedNative,
      socketRemoved: !existsSync(socketPath),
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust operator state passed: ${artifact}`);
