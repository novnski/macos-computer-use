// App-owned Rust engine transport E2E. One mcu-app host serves two independent MCP server
// processes; owner-bound authority and engine spans from both servers prove there is one engine store.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
  spawnSync,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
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
const artifact = resolve(root, `artifacts/rust-engine-ipc-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
const serverATrace = resolve(privateDirectory, "server-a-trace.jsonl");
const serverBTrace = resolve(privateDirectory, "server-b-trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Batch Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
const bundleId = "dev.novnski.macos-computer-use.fixture.engine-ipc";
const frameLimit = 32 * 1024;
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
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Batch Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type FixtureState = { pid: number; active: boolean; count: number };
type Observation = {
  observationId: string;
  app: { pid: number; active: boolean };
  elements: { id: string; identifier?: string }[];
};
type TraceEvent = {
  component: string;
  event: string;
  traceId?: string;
  fields?: { operation?: string; outcome?: string };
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
    await Bun.sleep(25);
    value = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(value)}`);
}
const childExit = (child: ChildProcessWithoutNullStreams) =>
  new Promise<number | null>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code)),
  );
const rawCall = (payload: string) =>
  new Promise<Record<string, unknown>>((resolveReply, rejectReply) => {
    const socket = createConnection(socketPath);
    let reply = "";
    const timer = setTimeout(() => {
      socket.destroy();
      rejectReply(new Error("raw engine call timed out"));
    }, 5_000);
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk) => {
      reply += String(chunk);
      const newline = reply.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        socket.end();
        resolveReply(
          JSON.parse(reply.slice(0, newline)) as Record<string, unknown>,
        );
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      rejectReply(error);
    });
  });
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const modeFailure = (extra: Record<string, string>) => {
  const env = processEnv();
  delete env.MACOS_COMPUTER_USE_MIGRATION_PROBE;
  delete env.MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER;
  delete env.MACOS_COMPUTER_USE_ENGINE_SOCKET;
  return spawnSync(resolve(root, "dist/mcu-server"), [], {
    cwd: root,
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout: 5_000,
  });
};
const serverTransport = (traceFile: string) =>
  new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-engine-ipc-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-engine-ipc",
      MACOS_COMPUTER_USE_TASK_ID: "shared-app-engine",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
const observe = async (client: Client): Promise<Observation> => {
  const response = await client.callTool(
    {
      name: "mcu_rust_observe",
      arguments: { app: bundleId, limit: 20, max_depth: 8 },
    },
    { timeout: 30_000 },
  );
  const text = response.content.find((item) => item.type === "text")?.text;
  assert.equal(response.isError, false, text ?? "observe returned no text");
  return rustObservation<Observation>(response);
};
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

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStdout = "";
let appStderr = "";
const clientA = new Client({ name: "rust-engine-ipc-a", version: "1" });
const clientB = new Client({ name: "rust-engine-ipc-b", version: "1" });
const transportA = serverTransport(serverATrace);
const transportB = serverTransport(serverBTrace);
let serverAStderr = "";
let serverBStderr = "";
let observationA!: Observation;
let observationB!: Observation;
let staleRefusal = "";
let pressResult = "";
let invalidReply!: Record<string, unknown>;
let oversizedReply!: Record<string, unknown>;
let hostExit: number | null = null;
let directoryMode = 0;
let socketMode = 0;
let socketRemoved = false;
const missingMode = modeFailure({});
assert.equal(missingMode.status, 78);
assert.match(missingMode.stderr, /requires explicit connected mode/);
const missingSocket = modeFailure({
  MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
});
assert.equal(missingSocket.status, 78);
assert.match(missingSocket.stderr, /requires MACOS_COMPUTER_USE_ENGINE_SOCKET/);
const ambiguousMode = modeFailure({
  MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
  MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
});
assert.equal(ambiguousMode.status, 78);
assert.match(ambiguousMode.stderr, /mutually exclusive/);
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
        MACOS_COMPUTER_USE_ENGINE_MAX_FRAME_BYTES: String(frameLimit),
        MACOS_COMPUTER_USE_READY_FILE: readyPath,
        MACOS_COMPUTER_USE_STOP_FILE: stopPath,
        MACOS_COMPUTER_USE_TRACE_FILE: appTrace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_RUN_ID: "rust-engine-ipc-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-engine-ipc",
        MACOS_COMPUTER_USE_TASK_ID: "shared-app-engine",
        MACOS_COMPUTER_USE_EPISODE_ID: "single",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  app.stdout.on("data", (chunk) => {
    appStdout += String(chunk);
  });
  app.stderr.on("data", (chunk) => {
    appStderr += String(chunk);
  });
  await eventually(
    async () => ({
      ready: existsSync(readyPath),
      socket: existsSync(socketPath),
    }),
    (state) => state.ready && state.socket,
    "app-owned engine socket readiness",
  );
  directoryMode = (await stat(privateDirectory)).mode & 0o777;
  assert.equal(directoryMode, 0o700);
  const socketStat = await stat(socketPath);
  assert.equal(socketStat.isSocket(), true);
  socketMode = socketStat.mode & 0o777;
  assert.equal(socketMode, 0o600);

  invalidReply = await rawCall("{not-json}\n");
  assert.equal(invalidReply.ok, false);
  assert.equal(
    (invalidReply.error as { code?: string } | undefined)?.code,
    "invalid_engine_frame",
  );
  oversizedReply = await rawCall(`${"x".repeat(frameLimit + 1)}\n`);
  assert.equal(oversizedReply.ok, false);
  assert.equal(
    (oversizedReply.error as { code?: string } | undefined)?.code,
    "invalid_engine_frame",
  );
  assert.match(
    (oversizedReply.error as { message?: string } | undefined)?.message ?? "",
    /exceeds 32768 bytes/,
  );

  transportA.stderr?.on("data", (chunk) => {
    serverAStderr += String(chunk);
  });
  transportB.stderr?.on("data", (chunk) => {
    serverBStderr += String(chunk);
  });
  await clientA.connect(transportA);
  await clientB.connect(transportB);
  // Public reads and probe reads share the same app-owned engine.
  const publicRead = async (name: string) => {
    const reply = await clientA.callTool({ name, arguments: {} });
    const text = reply.content.find((row) => row.type === "text")?.text ?? "";
    assert.notEqual(reply.isError, true, text);
    return (reply.structuredContent ?? JSON.parse(text)).data;
  };
  const inventory = await publicRead("macos_list_apps");
  assert.ok(
    inventory.apps.some(
      (row: { pid: number; bundleId: string; isRunning: boolean }) =>
        row.pid === fixture?.pid && row.bundleId === bundleId && row.isRunning,
    ),
  );
  const permissions = await publicRead("macos_permissions");
  assert.equal(permissions.accessibility, true);
  assert.equal(
    permissions.pid,
    app.pid,
    "permissions identify the app-owned engine",
  );
  const initial = await observe(clientA);
  assert.equal(initial.app.pid, fixture.pid);
  observationA = await observe(clientA);
  observationB = await observe(clientB);
  assert.notEqual(initial.observationId, observationA.observationId);
  assert.equal(observationA.app.pid, fixture.pid);
  assert.equal(observationB.app.pid, fixture.pid);
  assert.notEqual(observationA.observationId, observationB.observationId);

  // Observation authority is owner-bound in the one app-owned store (rust-publication-authority.md):
  // a session can never act through another session's observation, and another session's newer
  // look of the same app never retires this session's look.
  const foreign = await press(clientA, observationB);
  staleRefusal =
    foreign.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(foreign.isError, true, staleRefusal);
  assert.match(staleRefusal, /stale_observation/);
  assert.equal((await readState()).count, 0);

  const pressed = await press(clientA, observationA);
  pressResult =
    pressed.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(pressed.isError, false, pressResult);
  await eventually(
    readState,
    (state) => state.count === 1,
    "shared engine press",
  );
  assert.equal((await readState()).active, false);
  assertUserFocusKept(userFront, "app-owned Rust engine transport");

  await clientA.close();
  await clientB.close();
  await writeFile(stopPath, "stop\n");
  hostExit = await Promise.race([
    childExit(app),
    new Promise<never>((_, rejectExit) =>
      setTimeout(
        () => rejectExit(new Error("engine host did not stop")),
        5_000,
      ),
    ),
  ]);
  assert.equal(hostExit, 0);
  socketRemoved = !existsSync(socketPath);
  assert.equal(socketRemoved, true, "clean host shutdown removed socket");
} finally {
  await clientA.close().catch(() => {});
  await clientB.close().catch(() => {});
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

assert.equal(appStdout, "");
assert.equal(appStderr, "");
assert.equal(serverAStderr, "");
assert.equal(serverBStderr, "");
const parseTrace = async (path: string): Promise<TraceEvent[]> =>
  (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
const appEvents = await parseTrace(appTrace);
const serverAEvents = await parseTrace(serverATrace);
const serverBEvents = await parseTrace(serverBTrace);
const appEngineSpans = appEvents.filter(
  (event) =>
    event.event === "span_end" &&
    event.fields?.operation?.startsWith("engine."),
);
assert.ok(appEngineSpans.length >= 4, JSON.stringify(appEngineSpans));
for (const events of [serverAEvents, serverBEvents]) {
  assert.equal(
    events.some((event) => event.fields?.operation?.startsWith("engine.")),
    false,
    "connected MCP servers do not embed a second engine",
  );
}
const mcpTraceIds = new Set(
  [...serverAEvents, ...serverBEvents]
    .filter((event) => event.fields?.operation?.startsWith("mcp."))
    .map((event) => event.traceId)
    .filter((value): value is string => Boolean(value)),
);
// Snapshot readiness and per-connection session registration and cleanup are host-internal
// operations with their own root traces (runtime_session.rs), not children of an MCP tool span.
const internalOperations = new Set([
  "engine.snapshot",
  "engine.session_connected",
  "engine.session_disconnected",
]);
const mcpEngineSpans = appEngineSpans.filter(
  (event) => !internalOperations.has(event.fields?.operation ?? ""),
);
const operationCount = (operation: string) =>
  mcpEngineSpans.filter((event) => event.fields?.operation === operation)
    .length;
// Three observes, one cross-session refusal and one accepted press. Lifecycle status
// returns before engine span admission; the permission result independently checks its PID.
assert.deepEqual(
  {
    observe: operationCount("engine.observe"),
    press: operationCount("engine.press"),
    inventory: operationCount("engine.application_inventory"),
    permissions: operationCount("engine.worker_permissions"),
    other: mcpEngineSpans.filter(
      (event) =>
        ![
          "engine.observe",
          "engine.press",
          "engine.application_inventory",
          "engine.worker_permissions",
          "engine.observation_published",
        ].includes(event.fields?.operation ?? ""),
    ).length,
  },
  {
    observe: 3,
    press: 2,
    inventory: 1,
    permissions: 1,
    other: 0,
  },
  JSON.stringify(mcpEngineSpans),
);
assert.ok(
  mcpEngineSpans.every(
    (event) => event.traceId && mcpTraceIds.has(event.traceId),
  ),
  "trace ids cross the server/app boundary",
);
// A publication commit belongs to the MCP call that returned its observation.
const callTraces = new Set(
  mcpEngineSpans
    .filter(
      (event) => event.fields?.operation !== "engine.observation_published",
    )
    .map((event) => event.traceId),
);
assert.ok(
  mcpEngineSpans
    .filter(
      (event) => event.fields?.operation === "engine.observation_published",
    )
    .every((event) => callTraces.has(event.traceId)),
  JSON.stringify(mcpEngineSpans),
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      hostExit,
      failClosed: {
        missingMode: missingMode.status,
        missingSocket: missingSocket.status,
        ambiguousMode: ambiguousMode.status,
      },
      directoryMode: directoryMode.toString(8),
      socketMode: socketMode.toString(8),
      socketRemoved,
      invalidReply,
      oversizedReply,
      observationA,
      observationB,
      staleRefusal,
      pressResult: JSON.parse(pressResult),
      fixture: await readState(),
      appEngineSpans,
      serverATraceEvents: serverAEvents.length,
      serverBTraceEvents: serverBEvents.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust engine IPC passed: ${artifact}`);
