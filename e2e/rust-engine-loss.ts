// A connected server whose app-owned engine exits (docs/features/rust-session-runtime.md).
// Engine A is killed while one client is idle and another has a call in flight; engine B then
// starts at the same socket path. Each old server answers engine_transport_failed and exits,
// engine B never serves an old session's call, and a new client is served by B.
// A relay switches from live engine B to live engine C. The same owner guard rejects the
// old session at the receiver, even though its original owner is still alive.
import assert from "node:assert/strict";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type BackgroundApp, launchInBackground } from "./focus-guard.js";
import { engineLossProxy } from "./rust-engine-loss-proxy.js";
import { appBinary, privateEngineEnvironment } from "./rust-environment.js";
import { signForTests } from "./sign.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "guest-only");
const root = resolve(import.meta.dir, "..");
const artifact = resolve(root, `artifacts/rust-engine-loss-${Date.now()}`);
const privateDirectory = resolve(artifact, "private");
const socketPath = resolve(privateDirectory, "engine.sock");
const fixtureState = resolve(privateDirectory, "fixture.json");
const fixtureDirectory = resolve(artifact, "Loss Fixture.app");
const fixtureBinary = resolve(fixtureDirectory, "Contents/MacOS/batch-fixture");
const bundleId = "dev.novnski.macos-computer-use.fixture.engine-loss";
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
  `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleName</key><string>Loss Fixture</string><key>CFBundleExecutable</key><string>batch-fixture</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
);
signForTests(fixtureDirectory);

// biome-ignore lint/suspicious/noExplicitAny: production tool results are dynamic JSON.
type Json = any;
type Result = {
  ok: boolean;
  data: Json;
  error?: { code?: string; message?: string; details?: { outcome?: string } };
};
const processEnv = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number | undefined) => {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(test: () => boolean | Promise<boolean>, ms: number) {
  const deadline = Date.now() + ms;
  while (!(await test()) && Date.now() < deadline) await sleep(50);
  return test();
}
const exited = (child: ChildProcessWithoutNullStreams) =>
  child.exitCode !== null || child.signalCode !== null;

const hosts: ChildProcessWithoutNullStreams[] = [];
async function startHost(name: string, socket = socketPath) {
  const stop = resolve(privateDirectory, `stop-${name}`);
  const ready = resolve(privateDirectory, `ready-${name}`);
  const trace = resolve(privateDirectory, `host-${name}-trace.jsonl`);
  await rm(stop, { force: true });
  const host = spawn(appBinary(root), ["--engine-host"], {
    cwd: root,
    env: privateEngineEnvironment(
      root,
      {
        ...processEnv(),
        MACOS_COMPUTER_USE_RUST_APP_PREVIEW: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
        MACOS_COMPUTER_USE_READY_FILE: ready,
        MACOS_COMPUTER_USE_STOP_FILE: stop,
        MACOS_COMPUTER_USE_TRACE_FILE: trace,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
      },
      "engine-host",
    ),
    stdio: ["pipe", "pipe", "pipe"],
  });
  hosts.push(host);
  let stderr = "";
  host.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4000);
  });
  assert.ok(
    await until(
      () => exited(host) || (existsSync(ready) && existsSync(socket)),
      15_000,
    ),
    `engine host ${name} readiness`,
  );
  assert.equal(exited(host), false, `engine host ${name} exited: ${stderr}`);
  return { host, trace, socket, stop };
}

const servers: { client: Client; transport: StdioClientTransport }[] = [];
function newClient(name: string, socket: string) {
  const env = processEnv();
  delete env.MACOS_COMPUTER_USE_MIGRATION_PROBE;
  const transport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...env,
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: socket,
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(
        privateDirectory,
        `server-${name}-trace.jsonl`,
      ),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: `rust-engine-loss-${name}`, version: "1" });
  servers.push({ client, transport });
  return { client, transport };
}
async function connect(name: string, socket = socketPath) {
  const { client, transport } = newClient(name, socket);
  await client.connect(transport);
  return { client, pid: transport.pid ?? undefined };
}
async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Result> {
  const result = await client.callTool(
    { name, arguments: args },
    { timeout: 60_000, signal },
  );
  const structured = result.structuredContent as Result | undefined;
  if (structured && typeof structured.ok === "boolean") return structured;
  const text =
    (result.content as { type: string; text?: string }[]).find(
      (item) => item.type === "text",
    )?.text ?? "";
  try {
    const parsed = JSON.parse(text) as Result;
    if (typeof parsed.ok === "boolean") return parsed;
  } catch {}
  return { ok: result.isError !== true, data: text, error: { message: text } };
}
const traceEvents = async (trace: string) =>
  (await readFile(trace, "utf8").catch(() => ""))
    .split("\n")
    .slice(0, -1) // Only complete lines are available while the process is writing.
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Json);
const engineSpans = async (trace: string) =>
  (await traceEvents(trace))
    .filter(
      (event) =>
        event.event === "span_start" &&
        String(event.fields?.operation ?? "").startsWith("engine."),
    )
    .map((event) => String(event.fields.operation));

let fixture: BackgroundApp | undefined;
let proxy: Awaited<ReturnType<typeof engineLossProxy>> | undefined;
const record: Record<string, unknown> = {};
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
  const a = await startHost("a");
  const idle = await connect("idle");
  const busy = await connect("busy");
  const observed = await call(idle.client, "macos_observe", {
    app: bundleId,
    limit: 20,
  });
  assert.equal(observed.ok, true, JSON.stringify(observed.error));
  assert.equal(
    (await call(busy.client, "macos_list_apps")).ok,
    true,
    "busy client starts on engine A",
  );

  const waitArgs = {
    app: bundleId,
    conditions: [
      {
        kind: "element",
        state: "appears",
        match: { identifier: "rust.engine-loss.never" },
      },
    ],
    timeoutMs: 20_000,
  };
  const admittedWaits = async () =>
    (await engineSpans(a.trace)).filter(
      (operation) =>
        operation === "engine.compatibility_wait" ||
        operation === "engine.wait",
    ).length;

  // A prior cancelled request leaves a tombstone and cannot block the idle client's loss reply.
  const cancel = new AbortController();
  const cancelled = call(
    idle.client,
    "macos_wait",
    waitArgs,
    cancel.signal,
  ).then(
    () => false,
    () => true,
  );
  assert.ok(await until(async () => (await admittedWaits()) === 1, 5_000));
  cancel.abort();
  assert.equal(await cancelled, true, "client cancelled the admitted wait");
  const idleTrace = resolve(privateDirectory, "server-idle-trace.jsonl");
  assert.ok(
    await until(
      async () =>
        (await traceEvents(idleTrace)).some(
          (event) => event.event === "mcp_progress_cancel_observed",
        ),
      5_000,
    ),
    "server observed the cancellation notification",
  );

  // A read in flight on the busy client when engine A dies.
  const pending = call(busy.client, "macos_wait", waitArgs);
  assert.ok(
    await until(async () => (await admittedWaits()) === 2, 5_000),
    "engine A admitted the fixture wait",
  );
  record.waitObservedInFlight = true;
  a.host.kill("SIGKILL");
  assert.ok(await until(() => exited(a.host), 5_000), "engine A ended");

  const inFlight = await Promise.race([
    pending,
    sleep(15_000).then(() => undefined),
  ]);
  assert.ok(inFlight, "the in-flight call was answered");
  assert.equal(inFlight.ok, false, JSON.stringify(inFlight));
  assert.equal(
    inFlight.error?.code,
    "engine_transport_failed",
    JSON.stringify(inFlight),
  );
  assert.match(inFlight.error?.message ?? "", /do not replay/);
  assert.equal(inFlight.error?.details?.outcome, "unknown");
  assert.ok(
    await until(() => !alive(busy.pid), 10_000),
    "the busy server exited after answering its in-flight call",
  );
  // An idle server waits for the next call so it can report the lost engine.
  await sleep(1_000);
  assert.equal(alive(idle.pid), true, "the idle server is still waiting");

  const b = await startHost("b");
  const lost = await call(idle.client, "macos_observe", {
    app: bundleId,
    limit: 20,
  });
  assert.equal(lost.ok, false, JSON.stringify(lost));
  assert.equal(
    lost.error?.code,
    "engine_transport_failed",
    JSON.stringify(lost),
  );
  assert.ok(
    await until(() => !alive(idle.pid), 10_000),
    "the idle server exited after reporting the lost engine",
  );
  const fresh = await connect("fresh");
  const restarted = await call(fresh.client, "macos_observe", {
    app: bundleId,
    limit: 20,
  });
  assert.equal(restarted.ok, true, JSON.stringify(restarted.error));
  await fresh.client.close();
  assert.ok(
    await until(() => !alive(fresh.pid), 10_000),
    "direct fresh server stopped",
  );

  const proxyPath = resolve(privateDirectory, "relay.sock");
  proxy = await engineLossProxy(proxyPath, b.socket);
  const relayed = await connect("relayed", proxyPath);
  const relayedObservation = await call(relayed.client, "macos_observe", {
    app: bundleId,
    limit: 20,
  });
  assert.equal(
    relayedObservation.ok,
    true,
    JSON.stringify(relayedObservation.error),
  );
  const registration = proxy.requests.find(
    ({ frame }) => frame.request?.method === "session_connected",
  );
  assert.equal(registration?.frame.session_id?.expectedOwner.pid, b.host.pid);
  assert.ok(registration?.frame.session_id);

  const c = await startHost("c", resolve(privateDirectory, "other.sock"));
  proxy.switchTo(c.socket);
  const beforeSwitchCall = proxy.requests.length;
  const misrouted = await call(relayed.client, "macos_observe", {
    app: bundleId,
    limit: 20,
  });
  assert.equal(misrouted.ok, false, JSON.stringify(misrouted));
  assert.equal(misrouted.error?.code, "engine_transport_failed");
  assert.match(misrouted.error?.message ?? "", /do not replay/);
  assert.ok(
    await until(() => !alive(relayed.pid), 10_000),
    "relayed server exited",
  );
  assert.equal(
    exited(b.host),
    false,
    "B was still alive when C refused the old call",
  );
  const misroutedRequests = proxy.requests.slice(beforeSwitchCall);
  assert.equal(
    misroutedRequests.length,
    1,
    "old session made one attempt and no rollback",
  );
  assert.equal(misroutedRequests[0]?.to, c.socket);
  assert.deepEqual(
    misroutedRequests[0]?.frame.session_id,
    registration.frame.session_id,
  );
  assert.equal(proxy.refusals.length, 1);
  assert.equal(proxy.refusals[0]?.to, c.socket);
  assert.equal(proxy.refusals[0]?.reply.error?.outcome, "refused");

  assert.equal(misrouted.error?.details?.outcome, "refused");

  const replacement = await connect("replacement", proxyPath);
  const replacementObservation = await call(
    replacement.client,
    "macos_observe",
    {
      app: bundleId,
      limit: 20,
    },
  );
  assert.equal(
    replacementObservation.ok,
    true,
    JSON.stringify(replacementObservation.error),
  );
  await replacement.client.close();
  assert.ok(
    await until(() => !alive(replacement.pid), 10_000),
    "replacement server stopped",
  );

  proxy.hideOwnerBinding();
  const beforeLegacy = proxy.requests.length;
  const legacy = newClient("missing-owner-guard", proxyPath);
  let legacyStderr = "";
  legacy.transport.stderr?.on("data", (chunk) => {
    legacyStderr = `${legacyStderr}${chunk}`.slice(-4000);
  });
  await assert.rejects(legacy.client.connect(legacy.transport));
  assert.ok(
    await until(
      () =>
        legacyStderr.includes(
          "engine does not advertise session owner binding",
        ),
      5_000,
    ),
    legacyStderr,
  );
  assert.deepEqual(
    proxy.requests
      .slice(beforeLegacy)
      .map(({ frame }) => frame.request?.method),
    ["health"],
    "older engines must be refused before registration",
  );

  await writeFile(b.stop, "stop\n");
  await writeFile(c.stop, "stop\n");
  assert.ok(await until(() => exited(b.host), 5_000), "engine B stopped");
  assert.ok(await until(() => exited(c.host), 5_000), "engine C stopped");

  // Every process has exited, so each trace is complete. Engine B served the new client's MCP
  // traces and never one from either old session.
  const traceIds = async (name: string) =>
    new Set(
      (
        await traceEvents(
          resolve(privateDirectory, `server-${name}-trace.jsonl`),
        )
      )
        .filter((event) =>
          String(event.fields?.operation ?? "").startsWith("mcp."),
        )
        .map((event) => String(event.traceId)),
    );
  const oldTraces = new Set([
    ...(await traceIds("idle")),
    ...(await traceIds("busy")),
  ]);
  const freshTraces = await traceIds("fresh");
  const servedByB = (await traceEvents(b.trace)).filter(
    (event) =>
      event.event === "span_start" &&
      String(event.fields?.operation ?? "").startsWith("engine.") &&
      event.traceId,
  );
  assert.deepEqual(
    servedByB.filter((event) => oldTraces.has(String(event.traceId))),
    [],
    "engine B never served an old session",
  );
  assert.ok(
    servedByB.some((event) => freshTraces.has(String(event.traceId))),
    JSON.stringify(servedByB.map((event) => event.fields?.operation)),
  );
  for (const name of ["busy", "idle", "relayed"]) {
    const trace = await traceEvents(
      resolve(privateDirectory, `server-${name}-trace.jsonl`),
    );
    assert.ok(
      trace.some(
        (event) =>
          event.event === "server_stop" && event.fields?.clean === true,
      ),
      `${name} server recorded a clean shutdown`,
    );
  }
  const relayedTraces = await traceIds("relayed");
  const replacementTraces = await traceIds("replacement");
  const servedByC = (await traceEvents(c.trace)).filter(
    (event) =>
      event.event === "span_start" &&
      String(event.fields?.operation ?? "").startsWith("engine.") &&
      event.traceId,
  );
  assert.equal(
    servedByC.some((event) => relayedTraces.has(String(event.traceId))),
    false,
  );
  assert.equal(
    servedByC.some((event) => replacementTraces.has(String(event.traceId))),
    true,
  );
  Object.assign(record, {
    proxyRefusals: proxy.refusals,
    misroutedRequests,
    legacyStderr,
    inFlight: inFlight.error,
    lost: lost.error,
    restartedObservation: restarted.data?.observationId,
    engineBOperations: servedByB.map((event) => event.fields?.operation),
  });
} finally {
  for (const server of servers) await server.client.close().catch(() => {});
  await proxy?.close();
  for (const host of hosts) if (!exited(host)) host.kill("SIGTERM");
  fixture?.kill();
}
await writeFile(
  resolve(artifact, "result.json"),
  `${JSON.stringify({ outcome: "passed", ...record }, null, 2)}\n`,
);
console.log(`rust engine loss passed: ${artifact}`);
