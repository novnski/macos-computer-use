// Cooperative safe-read cancellation E2E. A large native AX tree keeps observation active long
// enough to cancel by MCP AbortController and by closing the server transport.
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
import { resultText } from "./rust-js-connection.js";
import { rustObservation } from "./rust-observation-result.js";
import { signForTests } from "./sign.js";

const root = resolve(import.meta.dir, "..");
const javascript = process.argv.includes("--javascript");
const artifact = resolve(
  root,
  `artifacts/${javascript ? "rust-js-native-cancel" : "rust-engine-read-cancel"}-${Date.now()}`,
);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const readyPath = resolve(privateDirectory, "ready");
const stopPath = resolve(privateDirectory, "stop");
const appTrace = resolve(privateDirectory, "app-trace.jsonl");
const primaryTrace = resolve(privateDirectory, "primary-server-trace.jsonl");
const disconnectTrace = resolve(
  privateDirectory,
  "disconnect-server-trace.jsonl",
);
const recoveryTrace = resolve(privateDirectory, "recovery-server-trace.jsonl");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Rust Slow Read Fixture.app");
const fixtureBinary = resolve(
  fixtureDirectory,
  "Contents/MacOS/slow-read-fixture",
);
const bundleId = "dev.novnski.macos-computer-use.fixture.engine-read-cancel";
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
    "e2e/RustSlowReadFixture.swift",
    "-o",
    fixtureBinary,
  ],
  { cwd: root, stdio: "inherit" },
);
await writeFile(
  resolve(fixtureDirectory, "Contents/Info.plist"),
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Rust Slow Read Fixture</string><key>CFBundleExecutable</key><string>slow-read-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

type TraceEvent = {
  event: string;
  fields?: { operation?: string; outcome?: string; durationMs?: number };
};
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
const makeTransport = (traceFile: string) =>
  new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: migrationProbeEnvironment({
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socketPath,
      MACOS_COMPUTER_USE_ENGINE_REQUEST_TIMEOUT_MS: "10000",
      MACOS_COMPUTER_USE_TRACE_FILE: traceFile,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_RUN_ID: "rust-engine-read-cancel-e2e",
      MACOS_COMPUTER_USE_SUITE: "rust-engine-read-cancel",
      MACOS_COMPUTER_USE_TASK_ID: "safe-read-cancellation",
      MACOS_COMPUTER_USE_EPISODE_ID: "single",
    }),
    stderr: "pipe",
  });
const traceEvents = async (): Promise<TraceEvent[]> => {
  const text = await readFile(appTrace, "utf8").catch(() => "");
  return text
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
};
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
const callObserve = (client: Client, limit: number, signal?: AbortSignal) =>
  client.callTool(
    javascript
      ? {
          name: "mcu_rust_js",
          arguments: {
            code: `var observed = await cua.call('native.observe',${JSON.stringify({ app: bundleId, limit, max_depth: 32 })}); nodeRepl.write(JSON.stringify(observed));`,
            timeout_ms: 30000,
          },
        }
      : {
          name: "mcu_rust_observe",
          arguments: { app: bundleId, limit, max_depth: 32 },
        },
    { timeout: 30_000, signal },
  );
const elements = (
  result: Awaited<ReturnType<typeof callObserve>>,
): unknown[] =>
  javascript
    ? JSON.parse(resultText(result)).elements
    : rustObservation<{ elements: unknown[] }>(result).elements;

const userFront = frontmostApp();
let fixture: BackgroundApp | undefined;
let app: ChildProcessWithoutNullStreams | undefined;
let appStderr = "";
const primary = new Client({ name: "read-cancel-primary", version: "1" });
const disconnect = new Client({ name: "read-cancel-disconnect", version: "1" });
const recovery = new Client({ name: "read-cancel-recovery", version: "1" });
const primaryTransport = makeTransport(primaryTrace);
const disconnectTransport = makeTransport(disconnectTrace);
const recoveryTransport = makeTransport(recoveryTrace);
let serverStderr = "";
let abortError = "";
let disconnectError = "";
let resetError: string | undefined;
let resetFreshElements: number | undefined;
let freshElements = 0;
let recoveredElements = 0;
let hostExit: number | null = null;
try {
  fixture = await launchInBackground(
    fixtureDirectory,
    [fixtureState],
    async () =>
      existsSync(fixtureState)
        ? (JSON.parse(await readFile(fixtureState, "utf8")) as { pid: number })
            .pid
        : undefined,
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
        MACOS_COMPUTER_USE_RUN_ID: "rust-engine-read-cancel-e2e",
        MACOS_COMPUTER_USE_SUITE: "rust-engine-read-cancel",
        MACOS_COMPUTER_USE_TASK_ID: "safe-read-cancellation",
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
  for (const transport of [
    primaryTransport,
    disconnectTransport,
    recoveryTransport,
  ]) {
    transport.stderr?.on("data", (chunk) => {
      serverStderr += String(chunk);
    });
  }

  await primary.connect(primaryTransport);
  const controller = new AbortController();
  const aborted = callObserve(primary, 2_000, controller.signal).then(
    () => "unexpected success",
    (error: unknown) => String(error),
  );
  await Bun.sleep(25);
  const abortStarted = Date.now();
  controller.abort();
  abortError = await aborted;
  assert.match(abortError, /abort|cancel/i);
  assert.ok(
    Date.now() - abortStarted < 2_000,
    "safe read cancellation returned promptly",
  );
  const fresh = await callObserve(primary, 20);
  const freshText =
    fresh.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(fresh.isError, false, freshText);
  freshElements = elements(fresh).length;
  assert.ok(freshElements > 0);

  if (javascript) {
    const startedReads = (events: TraceEvent[]) =>
      events.filter(
        (event) =>
          event.event === "span_start" &&
          event.fields?.operation === "engine.observe",
      ).length;
    const beforeReset = startedReads(await traceEvents());
    const reading = callObserve(primary, 2_000);
    await eventually(
      traceEvents,
      (events) => startedReads(events) > beforeReset,
      "JavaScript native read started",
    );
    const reset = await primary.callTool({
      name: "mcu_rust_js_reset",
      arguments: {},
    });
    assert.notEqual(reset.isError, true, resultText(reset));
    const resetRead = await reading;
    assert.equal(resetRead.isError, true, resultText(resetRead));
    resetError = resultText(resetRead);
    assert.match(resetError, /generation_invalidated|cancelled/);
    const afterReset = await callObserve(primary, 20);
    assert.notEqual(afterReset.isError, true, resultText(afterReset));
    resetFreshElements = elements(afterReset).length;
    assert(resetFreshElements > 0);
  }

  await disconnect.connect(disconnectTransport);
  // The server may answer a cancelled cell before it exits, or close first. Either way the read
  // must not report success.
  const disconnected = callObserve(disconnect, 2_000).then(
    (result) =>
      result.isError === true ? resultText(result) : "unexpected success",
    (error: unknown) => String(error),
  );
  await Bun.sleep(25);
  const disconnectPid = disconnectTransport.pid;
  assert.ok(disconnectPid, "disconnect server pid is available");
  process.kill(disconnectPid, "SIGTERM");
  disconnectError = await Promise.race([
    disconnected,
    new Promise<never>((_, rejectDisconnect) =>
      setTimeout(
        () => rejectDisconnect(new Error("safe read stayed orphaned")),
        5_000,
      ),
    ),
  ]);
  assert.match(disconnectError, /abort|cancel|close|transport/i);
  await disconnect.close().catch(() => {});

  await recovery.connect(recoveryTransport);
  const recovered = await callObserve(recovery, 20);
  const recoveredText =
    recovered.content.find((item) => item.type === "text")?.text ?? "";
  assert.equal(recovered.isError, false, recoveredText);
  recoveredElements = elements(recovered).length;
  assert.ok(recoveredElements > 0);
  assertUserFocusKept(userFront, "safe read cancellation");

  await primary.close();
  await recovery.close();
  const exitPromise = childExit(app);
  await writeFile(stopPath, "stop\n");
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
} finally {
  await primary.close().catch(() => {});
  await disconnect.close().catch(() => {});
  await recovery.close().catch(() => {});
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
const finalTrace = await traceEvents();
const observeEnds = finalTrace.filter(
  (event) =>
    event.event === "span_end" && event.fields?.operation === "engine.observe",
);
assert.equal(
  observeEnds.filter((event) => event.fields?.outcome === "cancelled").length,
  javascript ? 3 : 2,
);
assert.ok(
  observeEnds
    .filter((event) => event.fields?.outcome === "cancelled")
    .every(
      (event) => (event.fields?.durationMs ?? Number.POSITIVE_INFINITY) < 2_000,
    ),
  "app-side safe reads cancel within two seconds",
);
assert.equal(
  observeEnds.filter((event) => event.fields?.outcome === "success").length,
  javascript ? 3 : 2,
);
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify(
    {
      outcome: "passed",
      javascript,
      abortError,
      disconnectError,
      resetError,
      resetFreshElements,
      freshElements,
      recoveredElements,
      hostExit,
      socketRemoved: !existsSync(socketPath),
      observeEnds,
      traceEvents: finalTrace.length,
    },
    null,
    2,
  )}\n`,
);
console.log(`rust engine read cancellation passed: ${artifact}`);
