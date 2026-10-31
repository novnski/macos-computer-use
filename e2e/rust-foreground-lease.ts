// Foreground key-lease E2E. Default policy refuses without consuming authority; app-owned Always
// policy then activates the fixture, delivers a real session key while active and restores the user.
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
const artifact = resolve(root, `artifacts/rust-foreground-lease-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const operatorPath = resolve(privateDirectory, "operator-command.json");
const operatorTemp = `${operatorPath}.tmp`;
const policyPath = resolve(privateDirectory, "foreground-policy.json");
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Key Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-key-fixture",
);
const injector = resolve(artifact, "external-input");
const bundleId = "dev.novnski.macos-computer-use.fixture.foreground-lease";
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
    "e2e/RustKeyFixture.swift",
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
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Key Fixture</string><key>CFBundleExecutable</key><string>rust-key-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = {
  pid: number;
  active: boolean;
  events: { kind: string; keyCode: number; active: boolean }[];
};
type Observation = {
  observationId: string;
  elements: { id: string; identifier?: string }[];
};
type LeaseResult = {
  dispatched: boolean;
  foregroundLease?: {
    targetPid: number;
    previousPid?: number;
    activated: boolean;
    activationMethod: string;
    restored: boolean;
    restoreMethod: string;
  };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const readState = async (): Promise<FixtureState> =>
  JSON.parse(await readFile(fixtureState, "utf8"));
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
const command = async (value: Record<string, unknown>) => {
  await writeFile(operatorTemp, `${JSON.stringify(value)}\n`);
  await rename(operatorTemp, operatorPath);
  await eventually(
    async () => existsSync(operatorPath),
    (exists) => !exists,
    `operator command ${String(value.action)}`,
  );
};
const observe = async (client: Client): Promise<Observation> => {
  const result = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 40, max_depth: 8 },
    },
    { timeout: 30_000 },
  );
  const text = result.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(result.isError, false, text);
  return rustObservation<Observation>(result);
};
const hold = (client: Client, observation: Observation, signal?: AbortSignal) =>
  client.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: observation.observationId,
        key: "shift+space",
        duration_ms: 5_000,
        foreground: "lease",
      },
    },
    { timeout: 30_000, signal },
  );
const resultText = (result: Awaited<ReturnType<typeof hold>>) =>
  result.content.find((item) => item.type === "text")?.text ?? "";

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
let serverStderr = "";
const client = new Client({ name: "rust-foreground-lease", version: "1" });
const transport = new StdioClientTransport({
  command: resolve(root, "dist/mcu-server"),
  env: migrationProbeEnvironment({
    ...processEnv(),
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
    MACOS_COMPUTER_USE_ENGINE_SESSION_ID: "foreground-lease-session",
    MACOS_COMPUTER_USE_TRACE_FILE: resolve(
      privateDirectory,
      "server-trace.jsonl",
    ),
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
  }),
  stderr: "pipe",
});
let deniedText = "";
let leaseResult!: LeaseResult;
let pauseRefusal = "";
let cancellationError = "";
let interventionRefusal = "";
let terminatedRefusal = "";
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
        MACOS_COMPUTER_USE_FOREGROUND_POLICY_FILE: policyPath,
        MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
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
    "foreground lease host readiness",
  );
  await client.connect(transport);
  assert.ok(userFront.pid > 0 && userFront.bundleId.length > 0);
  execFileSync("open", ["-b", userFront.bundleId]);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "stable user foreground before key lease",
  );
  const observed = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 40, max_depth: 8 },
    },
    { timeout: 30_000 },
  );
  const observedText =
    observed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(observed.isError, false, observedText);
  const observation = rustObservation<Observation>(observed);

  const denied = await client.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: observation.observationId,
        key: "escape",
        foreground: "lease",
      },
    },
    { timeout: 30_000 },
  );
  deniedText = denied.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(denied.isError, true, deniedText);
  assert.match(deniedText, /foreground_blocked_by_policy/);
  assert.deepEqual((await readState()).events, []);

  await command({
    action: "set_foreground_policy",
    mode: "always",
    idle_seconds: 30,
  });
  await eventually(
    async () => {
      const result = await client.callTool(
        { name: "mcu_rust_operator_status", arguments: {} },
        { timeout: 30_000 },
      );
      const text =
        result.content.find((item) => item.type === "text")?.text ?? "";
      return JSON.parse(text) as { foregroundPolicy?: { mode?: string } };
    },
    (status) => status.foregroundPolicy?.mode === "always",
    "always policy visible",
  );
  const leased = await client.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: observation.observationId,
        key: "escape",
        foreground: "lease",
      },
    },
    { timeout: 30_000 },
  );
  const leasedText =
    leased.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(leased.isError, false, leasedText);
  leaseResult = JSON.parse(leasedText) as LeaseResult;
  assert.equal(leaseResult.dispatched, true);
  assert.equal(leaseResult.foregroundLease?.targetPid, fixture.pid);
  assert.equal(leaseResult.foregroundLease?.previousPid, userFront.pid);
  assert.equal(leaseResult.foregroundLease?.activated, true);
  assert.equal(leaseResult.foregroundLease?.restored, true);
  const delivered = await eventually(
    readState,
    (state) => state.events.length === 2,
    "foreground Escape delivery",
  );
  assert.deepEqual(
    delivered.events.map((event) => [event.kind, event.keyCode, event.active]),
    [
      ["key_down", 53, true],
      ["key_up", 53, true],
    ],
  );
  assertUserFocusKept(userFront, "foreground key lease");

  const pauseObservation = await observe(client);
  const pausedHold = hold(client, pauseObservation);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 49,
      ).length === 1,
    "paused lease reached fixture",
  );
  await command({ action: "pause" });
  const paused = await pausedHold;
  pauseRefusal = resultText(paused);
  assert.equal(paused.isError, true, pauseRefusal);
  assert.match(pauseRefusal, /foreground_lease_interrupted/);
  assert.match(pauseRefusal, /do not replay/);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ).length === 1,
    "paused lease released Space",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "paused lease restored previous app",
  );
  const pausedReplay = await client.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: pauseObservation.observationId,
        key: "escape",
        foreground: "lease",
      },
    },
    { timeout: 30_000 },
  );
  assert.equal(pausedReplay.isError, true, resultText(pausedReplay));
  assert.match(resultText(pausedReplay), /stale_observation/);
  await command({ action: "resume" });
  await eventually(
    async () => {
      const result = await client.callTool(
        { name: "mcu_rust_operator_status", arguments: {} },
        { timeout: 30_000 },
      );
      const text =
        result.content.find((item) => item.type === "text")?.text ?? "";
      return JSON.parse(text) as { paused: boolean };
    },
    (status) => !status.paused,
    "operator resumed",
  );

  const cancelledObservation = await observe(client);
  const controller = new AbortController();
  const cancelledHold = hold(
    client,
    cancelledObservation,
    controller.signal,
  ).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 49,
      ).length === 2,
    "cancelled lease reached fixture",
  );
  controller.abort();
  cancellationError = await cancelledHold;
  assert.match(cancellationError, /abort|cancel/i);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ).length === 2,
    "cancelled lease released Space",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "cancelled lease restored previous app",
  );
  await eventually(
    actionLockAvailable,
    Boolean,
    "cancelled lease released action lock",
  );
  const cancelledReplay = await client.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: cancelledObservation.observationId,
        key: "escape",
      },
    },
    { timeout: 30_000 },
  );
  assert.equal(cancelledReplay.isError, true, resultText(cancelledReplay));
  assert.match(resultText(cancelledReplay), /stale_observation/);

  const interventionObservation = await observe(client);
  const interruptedHold = hold(client, interventionObservation);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 49,
      ).length === 3,
    "interrupted lease reached fixture",
  );
  execFileSync(injector, [String(fixture.pid)]);
  const interrupted = await interruptedHold;
  interventionRefusal = resultText(interrupted);
  assert.equal(interrupted.isError, true, interventionRefusal);
  assert.match(interventionRefusal, /user_interaction_active/);
  assert.match(interventionRefusal, /do not replay/);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ).length === 3,
    "interrupted lease released Space",
  );
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "interrupted lease restored previous app",
  );
  await Bun.sleep(900);

  const terminatedObservation = await observe(client);
  const terminatedHold = hold(client, terminatedObservation);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 49,
      ).length === 4,
    "terminated lease reached fixture",
  );
  fixture.kill();
  await fixture.exited;
  const terminated = await terminatedHold;
  terminatedRefusal = resultText(terminated);
  assert.equal(terminated.isError, true, terminatedRefusal);
  assert.match(terminatedRefusal, /app_terminated|foreground_changed/);
  assert.match(terminatedRefusal, /do not replay/);
  assert.match(terminatedRefusal, /do not replay/);
  await eventually(
    async () => frontmostApp(),
    (front) => front.pid === userFront.pid,
    "terminated lease restored previous app",
  );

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
        () => rejectExit(new Error("foreground lease host did not exit")),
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
        fields?: { operation?: string; outcome?: string };
      },
  );
const keySpans = trace.filter(
  (event) =>
    event.event === "span_end" &&
    event.fields?.operation === "engine.press_key",
);
assert.ok(
  keySpans.filter((event) => event.fields?.outcome === "unknown").length >= 4,
  JSON.stringify(keySpans),
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      userFront,
      deniedText,
      leaseResult,
      pauseRefusal,
      cancellationError,
      interventionRefusal,
      terminatedRefusal,
      fixture: await readState(),
      hostExit,
      socketRemoved: !existsSync(socketPath),
      keySpans,
      traceEvents: trace.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust foreground lease passed: ${artifact}`);
