// Engine budget and host-shutdown cancellation E2E. A real held key must be released before the
// remote terminal error and before the app-owned engine host exits.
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
const artifact = resolve(root, `artifacts/rust-engine-deadline-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
const deadlineTrace = resolve(privateDirectory, "deadline-server-trace.jsonl");
const shutdownTrace = resolve(privateDirectory, "shutdown-server-trace.jsonl");
const disconnectTrace = resolve(
  privateDirectory,
  "disconnect-server-trace.jsonl",
);
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Key Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/rust-key-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.engine-deadline";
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
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Key Fixture</string><key>CFBundleExecutable</key><string>rust-key-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type KeyEvent = {
  kind: string;
  keyCode: number;
  flags: number;
  active: boolean;
};
type FixtureState = {
  pid: number;
  active: boolean;
  focus: string;
  events: KeyEvent[];
  secureUnchanged: boolean;
};
type Observation = {
  observationId: string;
  elements: { id: string; identifier?: string; focused?: boolean }[];
};
type TraceEvent = {
  event: string;
  fields?: { operation?: string; outcome?: string; errorCode?: string };
};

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
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const makeTransport = (timeoutMs: number, traceFile: string) =>
  new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_ENGINE_REQUEST_TIMEOUT_MS: String(timeoutMs),
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-engine-deadline-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-engine-deadline",
      MACOS_COMPUTER_USE_TASK_ID: "deadline-and-host-stop",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
const observe = async (client: Client): Promise<Observation> => {
  const response = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 40, max_depth: 8 },
    },
    { timeout: 30_000 },
  );
  const text = response.content.find((item) => item.type === "text")?.text;
  assert.equal(response.isError, false, text ?? "observe returned no text");
  return rustObservation<Observation>(response);
};
const hold = (client: Client, observation: Observation, signal?: AbortSignal) =>
  client.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: observation.observationId,
        key: "shift+space",
        duration_ms: 5_000,
      },
    },
    { timeout: 30_000, signal },
  );
const textOf = (result: Awaited<ReturnType<typeof hold>>) =>
  result.content.find((item) => item.type === "text")?.text ?? "";

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
const deadlineClient = new Client({ name: "engine-deadline", version: "1" });
const shutdownClient = new Client({ name: "engine-shutdown", version: "1" });
const disconnectClient = new Client({
  name: "engine-disconnect",
  version: "1",
});
const deadlineTransport = makeTransport(500, deadlineTrace);
const shutdownTransport = makeTransport(10_000, shutdownTrace);
const disconnectTransport = makeTransport(10_000, disconnectTrace);
let deadlineServerStderr = "";
let shutdownServerStderr = "";
let disconnectServerStderr = "";
let timeoutRefusal = "";
let timeoutReplay = "";
let cancellationError = "";
let disconnectError = "";
let shutdownRefusal = "";
let hostExit: number | null = null;
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState) ? (await readState()).pid : undefined,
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
        MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-engine-deadline-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-engine-deadline",
        MACOS_COMPUTER_USE_TASK_ID: "deadline-and-host-stop",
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
    "engine host readiness",
  );

  deadlineTransport.stderr?.on("data", (chunk) => {
    deadlineServerStderr += String(chunk);
  });
  await deadlineClient.connect(deadlineTransport);
  const deadlineObservation = await observe(deadlineClient);
  const timeoutStarted = Date.now();
  const timedOut = await hold(deadlineClient, deadlineObservation);
  timeoutRefusal = textOf(timedOut);
  assert.equal(timedOut.isError, true, timeoutRefusal);
  assert.match(timeoutRefusal, /request_timeout/);
  assert.match(timeoutRefusal, /do not replay/);
  assert.ok(
    Date.now() - timeoutStarted < 2_000,
    "deadline ended hold promptly",
  );
  const deadlineReleased = await eventually(
    readState,
    (state) =>
      state.events.some(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ),
    "deadline released Space",
  );
  assert.deepEqual(
    deadlineReleased.events.map((event) => [event.kind, event.keyCode]),
    [
      ["key_down", 49],
      ["key_up", 49],
    ],
  );
  const replay = await deadlineClient.callTool(
    {
      name: "mcu_rust_press_key",
      arguments: {
        observation_id: deadlineObservation.observationId,
        key: "escape",
      },
    },
    { timeout: 30_000 },
  );
  timeoutReplay = textOf(replay);
  assert.equal(replay.isError, true, timeoutReplay);
  assert.match(timeoutReplay, /stale_observation/);
  await deadlineClient.close();

  shutdownTransport.stderr?.on("data", (chunk) => {
    shutdownServerStderr += String(chunk);
  });
  await shutdownClient.connect(shutdownTransport);
  const cancellationObservation = await observe(shutdownClient);
  const cancellation = new AbortController();
  const pendingCancellation = hold(
    shutdownClient,
    cancellationObservation,
    cancellation.signal,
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
    "MCP-cancelled hold reached fixture",
  );
  const cancellationStarted = Date.now();
  cancellation.abort();
  cancellationError = await pendingCancellation;
  assert.match(cancellationError, /abort|cancel/i);
  assert.ok(
    Date.now() - cancellationStarted < 2_000,
    "MCP cancellation returned promptly",
  );
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ).length === 2,
    "MCP cancellation released Space",
  );

  disconnectTransport.stderr?.on("data", (chunk) => {
    disconnectServerStderr += String(chunk);
  });
  await disconnectClient.connect(disconnectTransport);
  const disconnectObservation = await observe(disconnectClient);
  // A terminating server cancels its in-flight call and may still write that call's terminal
  // result before its transport closes. That result must be the engine's cancellation refusal,
  // exactly as for host stop below; any other completed result is a failure.
  const pendingDisconnect = hold(disconnectClient, disconnectObservation).then(
    (result) =>
      result.isError === true &&
      /cancelled_after_dispatch/.test(textOf(result)) &&
      /do not replay/.test(textOf(result))
        ? textOf(result)
        : `unexpected success: ${JSON.stringify(result)}`,
    (error: unknown) => String(error),
  );
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 49,
      ).length === 3,
    "disconnect hold reached fixture",
  );
  const disconnectStarted = Date.now();
  const disconnectPid = disconnectTransport.pid;
  assert.ok(disconnectPid, "disconnect server pid is available");
  process.kill(disconnectPid, "SIGTERM");
  disconnectError = await Promise.race([
    pendingDisconnect,
    new Promise<never>((_, rejectDisconnect) =>
      setTimeout(
        () => rejectDisconnect(new Error("disconnected call stayed orphaned")),
        2_000,
      ),
    ),
  ]);
  assert.doesNotMatch(disconnectError, /^unexpected success/);
  assert.match(disconnectError, /cancel|close|abort|transport/i);
  assert.ok(
    Date.now() - disconnectStarted < 2_000,
    "server disconnect cancelled promptly",
  );
  await disconnectClient.close().catch(() => {});
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ).length === 3,
    "server disconnect released Space",
  );

  const shutdownObservation = await observe(shutdownClient);
  const pendingShutdown = hold(shutdownClient, shutdownObservation);
  await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_down" && event.keyCode === 49,
      ).length === 4,
    "shutdown hold reached fixture",
  );
  const exitPromise = childExit(app);
  const shutdownStarted = Date.now();
  await writeFile(stopPath, "stop\n");
  const stopped = await pendingShutdown;
  shutdownRefusal = textOf(stopped);
  assert.equal(stopped.isError, true, shutdownRefusal);
  assert.match(shutdownRefusal, /cancelled_after_dispatch/);
  assert.match(shutdownRefusal, /do not replay/);
  assert.ok(
    Date.now() - shutdownStarted < 2_000,
    "host stop cancelled promptly",
  );
  const shutdownReleased = await eventually(
    readState,
    (state) =>
      state.events.filter(
        (event) => event.kind === "key_up" && event.keyCode === 49,
      ).length === 4,
    "host stop released Space",
  );
  assert.equal(shutdownReleased.events.at(-1)?.kind, "key_up");
  hostExit = await Promise.race([
    exitPromise,
    new Promise<never>((_, rejectExit) =>
      setTimeout(
        () => rejectExit(new Error("engine host did not exit")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  assert.equal(existsSync(socketPath), false);
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "engine deadline and shutdown");
} finally {
  await deadlineClient.close().catch(() => {});
  await shutdownClient.close().catch(() => {});
  await disconnectClient.close().catch(() => {});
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
assert.equal(deadlineServerStderr, "");
assert.equal(shutdownServerStderr, "");
assert.equal(disconnectServerStderr, "");
const traceEvents = (await readFile(appTrace, "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line) as TraceEvent);
const keySpans = traceEvents.filter(
  (event) =>
    event.event === "span_end" &&
    event.fields?.operation === "engine.press_key",
);
assert.equal(keySpans.length, 5);
assert.equal(
  keySpans.filter((event) => event.fields?.outcome === "unknown").length,
  4,
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      timeoutRefusal,
      timeoutReplay,
      cancellationError,
      disconnectError,
      shutdownRefusal,
      hostExit,
      socketRemoved: !existsSync(socketPath),
      fixture: await readState(),
      keySpans,
      traceEvents: traceEvents.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust engine deadline passed: ${artifact}`);
