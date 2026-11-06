// Real app-engine/MCP batch transport, with a private byte-forwarding fault proxy. VM only.
// Failure inventory (written before implementation; see docs/features/protocol.md items 1–9):
// - Missing opt-in emits events; partial/coalesced frames lose or misidentify a terminal reply.
// - Progress claims unentered steps, reverses, floods, leaks content, or arrives after completion.
// - A slow peer, deadline or malformed/wrong-ID frame changes action behavior or is replayed.
// - A genuine terminal reply is lost after input, yet the outcome is reported as certain.
// - The separate cancel connection fails and an already-started batch delivers a later input.
// - A cancelled or finished task leaks progress into another session or survives cleanup.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { privateEngineEnvironment } from "./rust-environment.js";
import {
  batchFaultProxy,
  type FaultMode,
} from "./rust-native-batch-fault-proxy.js";
import { partialProgressSocket } from "./rust-native-batch-partial-peer.js";
import {
  cancelBlocked,
  coalescedFrames,
  deadlineDuringProgress,
  trickleTerminal,
  wrongProgressId,
} from "./rust-native-batch-progress-failures.js";
import { realBatchProgress } from "./rust-native-batch-progress-live.js";
import {
  congestedOutput,
  duplicateRequestId,
  duplicateTokens,
} from "./rust-native-batch-progress-sessions.js";
import { cancelWhileOutputBlocked } from "./rust-progress-cancel-congested.js";
import { tickMeetsRealCompletion } from "./rust-progress-tick-completion.js";
import { remoteCancellationHardStall } from "./rust-remote-cancellation-hard-stall.js";
import { eventually } from "./rust-startup-install-wire.js";
import { harness } from "./rust-workflows-harness.js";
import { socketPath } from "./socket-dir.js";

assert.equal(process.env.MACOS_COMPUTER_USE_E2E_VM, "1", "VM-only suite");
assert.equal(
  execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], {
    encoding: "utf8",
  }).trim(),
  "1",
);
const root = resolve(import.meta.dir, "..");
const artifact = resolve(
  root,
  `artifacts/rust-native-batch-transport-${Date.now()}`,
);
await mkdir(artifact, { recursive: true, mode: 0o700 });
await chmod(artifact, 0o700);
const cases: Record<string, unknown>[] = [];
const cleanupErrors: string[] = [];
let failure: unknown;
let h: Awaited<ReturnType<typeof harness>> | undefined;
let host: ChildProcess | undefined;
let stopFile: string | undefined;
let hostError = "";
let revision: unknown;
let buildIdentity:
  | Awaited<ReturnType<typeof harness>>["buildIdentity"]
  | undefined;
const clients: Client[] = [];
const proxies: Awaited<ReturnType<typeof batchFaultProxy>>[] = [];
type Response = Awaited<ReturnType<Client["callTool"]>>;
type Envelope = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: {
    code?: string;
    message?: string;
    details?: { outcome?: string; replay?: boolean };
  };
};
type Observation = {
  observationId: string;
  elements: {
    elementId: string;
    role?: string;
    title?: string;
    description?: string;
    value?: string;
  }[];
};

function envelope(reply: Response): Envelope {
  if (
    reply.structuredContent &&
    typeof reply.structuredContent === "object" &&
    "ok" in reply.structuredContent
  )
    return reply.structuredContent as Envelope;
  for (const part of reply.content) {
    if (part.type !== "text") continue;
    try {
      const value = JSON.parse(part.text) as Envelope;
      if (typeof value.ok === "boolean") return value;
    } catch {}
  }
  throw new Error(
    `public MCP response contained no JSON envelope; blocks: ${reply.content.map((part) => part.type).join(",")}`,
  );
}

async function checkpoint(value: Record<string, unknown>) {
  cases.push(value);
  await writeFile(
    resolve(artifact, "partial.json"),
    JSON.stringify({ cases }, null, 2),
  );
}

try {
  h = await harness();
  const selectedBuild = h.buildIdentity;
  buildIdentity = selectedBuild;
  revision = selectedBuild.source.commit;
  const engineSocket = socketPath("nb-engine.sock");
  const readyFile = resolve(h.privateDir, "nb-ready");
  stopFile = resolve(h.privateDir, "nb-stop");
  host = spawn(selectedBuild.worker, ["--engine-host"], {
    env: privateEngineEnvironment(root, {
      ...processEnv(),
      MACOS_COMPUTER_USE_ENGINE_SOCKET: engineSocket,
      MACOS_COMPUTER_USE_READY_FILE: readyFile,
      MACOS_COMPUTER_USE_STOP_FILE: stopFile,
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(
        h.privateDir,
        "nb-engine-trace.jsonl",
      ),
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  host.stderr?.on("data", (chunk) => {
    hostError = `${hostError}${chunk}`.slice(-8000);
  });
  await eventually(
    async () => existsSync(readyFile) && existsSync(engineSocket),
    Boolean,
    "private engine ready",
  );
  const fixture = h;
  let proxySequence = 0;

  async function withProxy(
    mode: FaultMode,
    body: (
      client: Client,
      proxy: Awaited<ReturnType<typeof batchFaultProxy>>,
      transport: StdioClientTransport,
      trace: string,
    ) => Promise<void>,
  ) {
    const proxyPath = socketPath(`nb-${mode}.sock`);
    const proxy = await batchFaultProxy(proxyPath, engineSocket, mode);
    proxies.push(proxy);
    await chmod(proxyPath, 0o600);
    const client = new Client({ name: `native-batch-${mode}`, version: "1" });
    clients.push(client);
    const trace = resolve(artifact, `mcp-${mode}-${++proxySequence}.jsonl`);
    const transport = new StdioClientTransport({
      command: selectedBuild.serverAlias,
      env: {
        ...processEnv(),
        MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
        MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
        MACOS_COMPUTER_USE_ENGINE_SOCKET: proxyPath,
        MACOS_COMPUTER_USE_LOG_STDERR: "0",
        MACOS_COMPUTER_USE_TRACE_FILE: trace,
      },
      stderr: "pipe",
    });
    await client.connect(transport);
    try {
      await body(client, proxy, transport, trace);
    } finally {
      await client.close();
      clients.splice(clients.indexOf(client), 1);
      await proxy.close();
      proxies.splice(proxies.indexOf(proxy), 1);
      await rm(proxyPath, { force: true });
    }
  }

  async function observation(client: Client) {
    const result = await client.callTool(
      {
        name: "macos_observe",
        arguments: {
          app: String(fixture.fixture.pid),
          limit: 300,
          max_depth: 24,
          format: "json",
        },
      },
      { timeout: 30000 },
    );
    const body = envelope(result);
    assert(body.ok && body.data, JSON.stringify(body.error));
    const value = body.data as Observation;
    const button = value.elements.find(
      (row) =>
        row.role === "AXButton" &&
        [row.title, row.description, row.value].includes("Increment"),
    );
    assert(button && value.observationId, "fresh fixture increment authority");
    return { observation: value, button };
  }
  const args = (
    value: Awaited<ReturnType<typeof observation>>,
    steps: Record<string, unknown>[],
  ) => ({
    app: String(fixture.fixture.pid),
    observationId: value.observation.observationId,
    steps,
  });

  await fixture.reset();
  await withProxy("observe", async (client, proxy) => {
    const observed = await observation(client);
    const reply = await client.callTool(
      {
        name: "macos_batch",
        arguments: args(observed, [{ type: "wait", ms: 50 }]),
      },
      { timeout: 30000 },
    );
    assert(envelope(reply).ok, "batch without progress completes");
    assert.deepEqual(proxy.receipt.requestedProgress, [false]);
    assert.equal(
      proxy.receipt.progressFrames,
      0,
      "non-opted-in caller sees no event frames",
    );
    assert.equal(proxy.receipt.terminalFrames, 1);
    await checkpoint({
      name: "no-token-one-terminal",
      proxy: { ...proxy.receipt },
      fixture: await fixture.readState(),
    });
  });

  await fixture.reset();
  await withProxy("coalesce", async (client, proxy, transport) => {
    const observed = await observation(client);
    const result = await coalescedFrames({
      client,
      proxy,
      transport,
      root,
      arguments: args(observed, [
        { type: "click", elementId: observed.button.elementId },
        { type: "wait", ms: 1500 },
        { type: "wait", ms: 1500 },
        { type: "click", elementId: observed.button.elementId },
      ]),
      readState: fixture.readState,
      parse: envelope,
    });
    await checkpoint(result);
  });

  await fixture.reset();
  await withProxy("observe", async (client, proxy) => {
    const observed = await observation(client);
    const result = await realBatchProgress({
      client,
      proxy,
      arguments: args(observed, [
        { type: "click", elementId: observed.button.elementId },
        { type: "wait", ms: 1500 },
        { type: "wait", ms: 1500 },
        { type: "click", elementId: observed.button.elementId },
      ]),
      readState: fixture.readState,
      parse: envelope,
    });
    await checkpoint(result);
  });

  await fixture.reset();
  await withProxy("observe", async (client, proxy, transport, trace) => {
    const observed = await observation(client);
    const evidence = await duplicateTokens({
      client,
      transport,
      proxyPath: proxy.path,
      root,
      artifact,
      trace,
      app: String(fixture.fixture.pid),
      observationId: observed.observation.observationId,
    });
    assert.equal(
      (await fixture.readState()).count,
      0,
      "token isolation dispatched no clicks",
    );
    assert.equal(proxy.receipt.batchRequests, 1);
    await checkpoint({
      name: "duplicate-token-peer-isolation-and-reuse",
      evidence,
      proxy: { ...proxy.receipt },
      fixture: await fixture.readState(),
    });
  });

  await fixture.reset();
  await withProxy("observe", async (client, proxy) => {
    const result = await congestedOutput({
      proxyPath: proxy.path,
      root,
      artifact,
      readState: fixture.readState,
      prepare: async (congestedClient) => {
        const observed = await observation(congestedClient);
        return args(observed, [
          { type: "click", elementId: observed.button.elementId },
          { type: "wait", ms: 4500 },
          { type: "click", elementId: observed.button.elementId },
        ]);
      },
    });
    assert.equal(
      proxy.receipt.batchRequests,
      1,
      "congestion cannot redispatch the batch",
    );
    assert(
      (await observation(client)).observation.observationId,
      "another MCP session remains usable",
    );
    await checkpoint({ ...result, proxy: { ...proxy.receipt } });
  });

  await fixture.reset();
  await withProxy("observe", async (_client, proxy) => {
    const result = await cancelWhileOutputBlocked({
      proxyPath: proxy.path,
      root,
      artifact,
      app: String(fixture.fixture.pid),
      readState: fixture.readState,
      observe: observation,
    });
    assert.equal(
      proxy.receipt.batchRequests,
      1,
      "output cancellation never redispatches the real batch",
    );
    await checkpoint({ ...result, proxy: { ...proxy.receipt } });
  });

  await fixture.reset();
  await withProxy("observe", async (client, proxy, transport) => {
    const observed = await observation(client);
    const result = await duplicateRequestId({
      client,
      transport,
      app: String(fixture.fixture.pid),
      arguments: args(observed, [
        { type: "click", elementId: observed.button.elementId },
        { type: "wait", ms: 4500 },
        { type: "click", elementId: observed.button.elementId },
      ]),
      readState: fixture.readState,
    });
    assert.equal(proxy.receipt.batchRequests, 1);
    await checkpoint({ ...result, proxy: { ...proxy.receipt } });
  });

  await fixture.reset();
  await withProxy("drop-terminal", async (client, proxy) => {
    const observed = await observation(client);
    const reply = await client.callTool(
      {
        name: "macos_batch",
        arguments: args(observed, [
          { type: "click", elementId: observed.button.elementId },
        ]),
      },
      { timeout: 30000, onprogress: () => {} },
    );
    const body = envelope(reply);
    assert.equal(body.ok, false);
    assert.equal(body.error?.details?.outcome, "unknown");
    assert.equal(body.error?.details?.replay, false);
    assert.match(body.error?.message ?? "", /observe.*do not replay/i);
    assert.equal(
      proxy.receipt.batchRequests,
      1,
      "one real engine batch request",
    );
    assert.equal(
      proxy.receipt.realCompletedTerminals,
      1,
      "actual engine terminal was produced",
    );
    assert.equal(
      proxy.receipt.droppedTerminals,
      1,
      "only that terminal was discarded",
    );
    await eventually(
      fixture.readState,
      (state) => state.count === 1,
      "first batch effect visible",
    );
    await Bun.sleep(600);
    assert.equal(
      (await fixture.readState()).count,
      1,
      "no second click or replay",
    );
    const fresh = await observation(client);
    assert(
      fresh.observation.observationId,
      "fresh observation after unknown result",
    );
    await checkpoint({
      name: "real-terminal-dropped-no-replay",
      result: body,
      proxy: { ...proxy.receipt },
      fixture: await fixture.readState(),
    });
  });

  await fixture.reset();
  await withProxy("wrong-progress-id", async (client, proxy) => {
    const observed = await observation(client);
    const result = await wrongProgressId({
      client,
      proxy,
      arguments: args(observed, [
        { type: "click", elementId: observed.button.elementId },
        { type: "wait", ms: 2000 },
        { type: "click", elementId: observed.button.elementId },
      ]),
      readState: fixture.readState,
      parse: envelope,
    });
    await checkpoint(result);
  });

  await fixture.reset();
  await withProxy("trickle", async (client, proxy) => {
    const observed = await observation(client);
    const result = await trickleTerminal({
      client,
      proxy,
      arguments: {
        ...args(observed, [
          { type: "click", elementId: observed.button.elementId },
          { type: "capture" },
          { type: "capture" },
          { type: "capture" },
          { type: "capture" },
        ]),
        finalCapture: true,
        timeoutMs: 60000,
      },
      readState: fixture.readState,
      parse: envelope,
      observe: () => observation(client),
    });
    await checkpoint(result);
  });

  await fixture.reset();
  await withProxy("hold-terminal", async (client, proxy, transport, trace) => {
    await checkpoint(
      await tickMeetsRealCompletion({
        client,
        proxy,
        transport,
        trace,
        root,
        artifact,
        app: String(fixture.fixture.pid),
        observe: observation,
        parse: envelope,
        readState: fixture.readState,
      }),
    );
  });

  await fixture.reset();
  await withProxy("hold-terminal", async (client, proxy) => {
    const observed = await observation(client);
    const result = await deadlineDuringProgress({
      client,
      proxy,
      arguments: {
        // The public schema has no timeoutMs, so this budget comes from the steps themselves.
        ...args(observed, [
          { type: "click", elementId: observed.button.elementId },
          { type: "wait", ms: 1000 },
          { type: "wait", ms: 1000 },
          { type: "wait", ms: 1000 },
        ]),
      },
      readState: fixture.readState,
      parse: envelope,
      observe: () => observation(client),
    });
    await checkpoint(result);
  });

  await fixture.reset();
  await withProxy(
    "hold-action-terminal",
    async (client, proxy, _transport, trace) => {
      const observed = await observation(client);
      const result = await remoteCancellationHardStall({
        client,
        proxy,
        trace,
        observationId: observed.observation.observationId,
        elementId: observed.button.elementId,
        readState: fixture.readState,
        observe: () => observation(client),
      });
      await checkpoint(result);
    },
  );

  await fixture.reset();
  await withProxy("block-cancel", async (client, proxy, transport, trace) => {
    const observed = await observation(client);
    const result = await cancelBlocked({
      client,
      proxy,
      transport,
      trace,
      arguments: args(observed, [
        { type: "click", elementId: observed.button.elementId },
        { type: "wait", ms: 4500 },
        { type: "click", elementId: observed.button.elementId },
      ]),
      readState: fixture.readState,
      observe: () => observation(client),
    });
    await checkpoint(result);
  });

  await fixture.reset();
  await withProxy("observe", async (client, proxy) => {
    const result = await partialProgressSocket({
      root,
      artifact,
      proxyPath: proxy.path,
      prepare: async (partialClient) => {
        const observed = await observation(partialClient);
        return args(observed, [
          { type: "click", elementId: observed.button.elementId },
          { type: "wait", ms: 4500 },
          { type: "click", elementId: observed.button.elementId },
        ]);
      },
      readState: fixture.readState,
      observe: () => observation(client),
    });
    await checkpoint({ ...result, proxy: { ...proxy.receipt } });
    assert.equal(
      result.status,
      "passed",
      "partial socketpair case remains explicitly unverified if not forced",
    );
    assert.equal(proxy.receipt.batchRequests, 1);
  });
} catch (error) {
  failure = error;
} finally {
  for (const client of clients)
    await client.close().catch((error) => cleanupErrors.push(String(error)));
  for (const proxy of proxies)
    await proxy.close().catch((error) => cleanupErrors.push(String(error)));
  if (host && stopFile) {
    await writeFile(stopFile, "stop\n").catch((error) =>
      cleanupErrors.push(String(error)),
    );
    try {
      await eventually(
        async () => host?.exitCode !== null || host?.signalCode !== null,
        Boolean,
        "private engine exits",
        15000,
      );
      if (host.exitCode !== 0)
        cleanupErrors.push(
          `private engine exit ${host.exitCode}/${host.signalCode}`,
        );
    } catch (error) {
      cleanupErrors.push(String(error));
      host.kill();
    }
  }
  if (h)
    await h.close(failure).catch((error) => cleanupErrors.push(String(error)));
  await writeFile(
    resolve(artifact, "result.json"),
    JSON.stringify(
      {
        ok: !failure && cleanupErrors.length === 0,
        failure: failure ? String(failure) : undefined,
        cleanupErrors,
        hostError,
        revision,
        buildIdentity,
        testSources: h?.testSources,
        cases,
      },
      null,
      2,
    ),
  );
}
if (failure || cleanupErrors.length)
  throw new Error(
    `native batch transport E2E failed; see ${artifact}/result.json`,
  );
console.log(
  JSON.stringify({ outcome: "passed", cases: cases.length, artifact }),
);
