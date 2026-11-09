// VM-only real MCP session isolation, cancellation and output-congestion scenarios.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { processEnv } from "./rust-action-settle-helpers.js";
import { ValvedStdio } from "./rust-mcp-output-valve.js";
import { eventually } from "./rust-startup-install-wire.js";

type Rpc = {
  id?: string | number;
  method?: string;
  params?: {
    name?: string;
    _meta?: { progressToken?: string | number };
    progressToken?: string | number;
    message?: string;
  };
};
type Note = { progress: number; total?: number; message?: string };
type ToolResponse = Awaited<ReturnType<Client["callTool"]>>;

/** Zero-byte optional progress is suppressed while real terminal and unrelated calls survive. */
export async function congestedOutput(input: {
  proxyPath: string;
  root: string;
  artifact: string;
  prepare: (client: Client) => Promise<Record<string, unknown>>;
  readState: () => Promise<{ count: number }>;
}) {
  const client = new Client({
    name: "native-batch-congested-output",
    version: "1",
  });
  const trace = resolve(input.artifact, "congested-mcp-trace.jsonl");
  const transport = new ValvedStdio(resolve(input.root, "dist/mcu-server"), {
    ...processEnv(),
    MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
    // js is parked: the default profile no longer publishes it.
    MACOS_COMPUTER_USE_TOOL_PROFILE: "full",
    MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
    MACOS_COMPUTER_USE_ENGINE_SOCKET: input.proxyPath,
    MACOS_COMPUTER_USE_LOG_STDERR: "0",
    MACOS_COMPUTER_USE_TRACE_FILE: trace,
  });
  let batchId: string | number | undefined;
  let terminalReplies = 0,
    malformedErrors = 0,
    exited = false;
  const fillers: Promise<ToolResponse | undefined>[] = [];
  const notes: Note[] = [];
  try {
    await client.connect(transport);
    const args = await input.prepare(client);
    const child = transport.child;
    assert(
      child?.pid && child.stdin,
      "the MCP process is test-owned and writes to the test's output valve",
    );
    const command = execFileSync(
      "/bin/ps",
      ["-p", String(child.pid), "-o", "command="],
      { encoding: "utf8" },
    ).trim();
    assert(
      command.startsWith(resolve(input.root, "dist/mcu-server")),
      "only the exact test-owned MCP child is controlled",
    );
    const send = transport.send.bind(transport),
      originalMessage = transport.onmessage;
    transport.send = async (message) => {
      const wire = message as unknown as Rpc;
      if (wire.method === "tools/call" && wire.params?.name === "macos_batch")
        batchId = wire.id;
      await send(message);
    };
    transport.onmessage = (message) => {
      const wire = message as unknown as Rpc & {
        result?: unknown;
        error?: { code?: number };
      };
      if (
        wire.id === batchId &&
        (wire.result !== undefined || wire.error !== undefined)
      )
        terminalReplies++;
      if (wire.id == null && wire.error?.code === -32600) {
        malformedErrors++;
        return;
      }
      if (!exited) originalMessage?.(message);
    };
    child.once("exit", () => {
      exited = true;
    });
    const framesStarted = async () =>
      (await readFile(trace, "utf8"))
        .split("\n")
        .filter((line) => line.includes('"event":"mcp_progress_frame_started"'))
        .length;
    const framesBeforeBlock = await framesStarted();
    transport.pauseOutput();
    const started = performance.now();
    for (let index = 0; index < 16; index++) {
      fillers.push(
        client
          .callTool(
            {
              name: "js",
              arguments: { code: `nodeRepl.write('x'.repeat(16000));` },
            },
            { timeout: 20000 },
          )
          .catch(() => undefined),
      );
    }
    // This exercises rmcp receive's direct FramedWrite error path while output is blocked.
    child.stdin.write('{"jsonrpc":"2.0","id":987654321,"method":17}\n');
    const batch = client.callTool(
      { name: "macos_batch", arguments: args },
      { timeout: 20000, onprogress: (note) => notes.push(note) },
    );
    await eventually(
      input.readState,
      (state) => state.count === 1,
      "first real click during output congestion",
    );
    assert(
      batchId !== undefined,
      "real MCP batch request identity was captured",
    );
    await eventually(
      input.readState,
      (state) => state.count === 2,
      "both real clicks finish while stdout remains paused",
      15000,
    );
    assert.equal(
      exited,
      false,
      "zero-byte progress congestion does not abort the session",
    );
    const beforeResume = performance.now() - started;
    assert.equal(
      await framesStarted(),
      framesBeforeBlock,
      "no optional frame began while the blocked output stayed closed",
    );
    const heldBytes = transport.heldBytes;
    transport.resumeOutput();
    const result = await batch;
    const fillerResults = await Promise.all(fillers);
    assert.notEqual(
      result.isError,
      true,
      "known terminal survives unstarted optional-note suppression",
    );
    assert(
      fillerResults.some((value) => value && value.isError !== true),
      "an unrelated MCP call also completes",
    );
    assert.equal(
      terminalReplies,
      1,
      "exactly one real terminal response was delivered",
    );
    assert.equal(
      malformedErrors,
      1,
      "the SDK direct malformed-request error was not dropped as progress",
    );
    const noteCount = notes.length;
    await Bun.sleep(1200);
    assert.equal(
      notes.length,
      noteCount,
      "no progress arrives after the terminal response",
    );
    assert.equal(
      (await input.readState()).count,
      2,
      "congestion caused no replay",
    );
    await input.prepare(client); // A fresh real observation proves the session remains usable.
    await client.close();
    const exit = await transport.waitForExit(12000);
    const events = (await readFile(trace, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string });
    assert(
      events.some((event) => event.event === "mcp_progress_output_suppressed"),
      "the run actually suppressed a congested optional note",
    );
    assert(
      !events.some((event) => event.event === "mcp_progress_output_aborted"),
      "unstarted congestion must not abort",
    );
    return {
      name: "unstarted-progress-congestion-preserves-terminal",
      beforeResume,
      heldBytes,
      exit,
      terminalReplies,
      malformedErrors,
      notes,
      trace,
      fixture: await input.readState(),
    };
  } finally {
    transport.resumeOutput();
    await client.close().catch(() => {});
  }
}

/** A duplicate active JSON-RPC request ID must not route a late result to another request. */
export async function duplicateRequestId(input: {
  client: Client;
  transport: StdioClientTransport;
  app: string;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
}) {
  const notes: Note[] = [];
  let id: string | number | undefined;
  const send = input.transport.send.bind(input.transport);
  input.transport.send = async (message) => {
    const wire = message as unknown as Rpc;
    if (wire.method === "tools/call" && wire.params?.name === "macos_batch")
      id = wire.id;
    await send(message);
  };
  try {
    const pending = input.client
      .callTool(
        { name: "macos_batch", arguments: input.arguments },
        { timeout: 20000, onprogress: (note) => notes.push(note) },
      )
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error: String(error) }),
      );
    await eventually(
      async () => ({
        state: await input.readState(),
        wait: notes.some((note) => /\(wait\)/.test(note.message ?? "")),
      }),
      (value) => value.state.count === 1 && value.wait,
      "first effect and real wait before duplicate request ID",
    );
    assert(id !== undefined);
    await input.transport.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "macos_observe", arguments: { app: input.app } },
    });
    const outcome = await pending;
    assert(
      "error" in outcome,
      "duplicate active request ID closes the affected MCP session",
    );
    await Bun.sleep(5500);
    const state = await input.readState();
    assert.equal(
      state.count,
      1,
      "duplicate ID never triggers later input or replay",
    );
    return {
      name: "duplicate-active-request-id-aborts-no-replay",
      notes,
      outcome,
      fixture: state,
    };
  } finally {
    input.transport.send = send;
  }
}

/** Same token on one peer is suppressed; a separate peer and later reuse remain independent. */
export async function duplicateTokens(input: {
  client: Client;
  transport: StdioClientTransport;
  proxyPath: string;
  root: string;
  artifact: string;
  trace: string;
  app: string;
  observationId: string;
}) {
  const {
    client,
    transport,
    proxyPath,
    root,
    artifact,
    trace,
    app,
    observationId,
  } = input;
  const firstNotes: Note[] = [],
    duplicateNotes: Note[] = [],
    otherNotes: string[] = [],
    reusedNotes: string[] = [];
  let token: string | number | undefined;
  let mode: "first" | "duplicate" | "reuse" | "cancel" = "first";
  const originalSend = transport.send.bind(transport),
    originalMessage = transport.onmessage;
  transport.send = async (message) => {
    const wire = message as unknown as Rpc;
    if (wire.method === "tools/call" && wire.params?.name === "macos_batch")
      token = wire.id;
    if (
      wire.method === "tools/call" &&
      wire.params?.name === "macos_wait" &&
      mode !== "first"
    ) {
      assert(token !== undefined && wire.params._meta);
      wire.params._meta.progressToken = token;
    }
    await originalSend(message);
  };
  transport.onmessage = (message) => {
    const wire = message as unknown as Rpc;
    if (
      (mode === "reuse" || mode === "cancel") &&
      wire.method === "notifications/progress" &&
      wire.params &&
      token !== undefined &&
      wire.params.progressToken === token
    ) {
      reusedNotes.push(wire.params.message ?? "");
      return; // SDK callbacks key by request ID; capture this deliberately reused wire token here.
    }
    originalMessage?.(message);
  };
  const peer = new Client({ name: "native-batch-other-peer", version: "1" });
  const peerTransport = new StdioClientTransport({
    command: resolve(root, "dist/mcu-server"),
    env: {
      ...processEnv(),
      MACOS_COMPUTER_USE_MIGRATION_PROBE: "0",
      MACOS_COMPUTER_USE_RUST_CONNECTED_SERVER: "1",
      MACOS_COMPUTER_USE_ENGINE_SOCKET: proxyPath,
      MACOS_COMPUTER_USE_LOG_STDERR: "0",
      MACOS_COMPUTER_USE_TRACE_FILE: resolve(
        artifact,
        "other-peer-trace.jsonl",
      ),
    },
    stderr: "pipe",
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await peer.connect(peerTransport);
    const batch = client.callTool(
      {
        name: "macos_batch",
        arguments: { app, observationId, steps: [{ type: "wait", ms: 5000 }] },
      },
      { timeout: 20000, onprogress: (note) => firstNotes.push(note) },
    );
    await eventually(
      async () => firstNotes.length,
      (count) => count >= 1,
      "first real batch progress",
    );
    assert(token !== undefined);
    const marker = resolve(artifact, "duplicate-token-ready");
    mode = "duplicate";
    const duplicate = client.callTool(
      {
        name: "macos_wait",
        arguments: {
          conditions: [{ kind: "file", path: marker, state: "exists" }],
          timeoutMs: 7000,
        },
      },
      { timeout: 12000, onprogress: (note) => duplicateNotes.push(note) },
    );
    const otherSend = peerTransport.send.bind(peerTransport),
      otherMessage = peerTransport.onmessage;
    peerTransport.send = async (message) => {
      const wire = message as unknown as Rpc;
      if (wire.method === "tools/call" && wire.params?.name === "macos_wait") {
        assert(wire.params._meta);
        wire.params._meta.progressToken = token;
      }
      await otherSend(message);
    };
    peerTransport.onmessage = (message) => {
      const wire = message as unknown as Rpc;
      if (
        wire.method === "notifications/progress" &&
        wire.params &&
        token !== undefined &&
        wire.params.progressToken === token
      ) {
        otherNotes.push(wire.params.message ?? "");
        return;
      }
      otherMessage?.(message);
    };
    const other = peer.callTool(
      {
        name: "macos_wait",
        arguments: {
          conditions: [{ kind: "file", path: marker, state: "exists" }],
          timeoutMs: 7000,
        },
      },
      { timeout: 12000, onprogress: () => {} },
    );
    timer = setTimeout(() => {
      void writeFile(marker, "ready\n");
    }, 2500);
    const [firstResult, duplicateResult, otherResult] = await Promise.all([
      batch,
      duplicate,
      other,
    ]);
    assert.notEqual(firstResult.isError, true);
    assert.notEqual(duplicateResult.isError, true);
    assert.notEqual(otherResult.isError, true);
    assert(
      firstNotes.length > 0 &&
        firstNotes.every((note) =>
          (note.message ?? "").startsWith("macos_batch:"),
        ),
      "same-token duplicate leaked progress into the first call",
    );
    assert.equal(duplicateNotes.length, 0);
    assert(
      otherNotes.some((message) => message.startsWith("macos_wait:")),
      "same token on another peer remains active",
    );
    const reuseMarker = resolve(artifact, "reused-token-ready");
    mode = "reuse";
    timer = setTimeout(() => {
      void writeFile(reuseMarker, "ready\n");
    }, 1800);
    const reused = await client.callTool(
      {
        name: "macos_wait",
        arguments: {
          conditions: [{ kind: "file", path: reuseMarker, state: "exists" }],
          timeoutMs: 5000,
        },
      },
      { timeout: 10000, onprogress: () => {} },
    );
    assert.notEqual(reused.isError, true);
    assert(
      reusedNotes.some((message) => message.startsWith("macos_wait:")),
      "token released after terminal reply",
    );
    const cancelMarker = resolve(artifact, "cancel-token-never-created");
    const controller = new AbortController();
    mode = "cancel";
    const beforeCancelNotes = reusedNotes.length;
    const cancelling = client
      .callTool(
        {
          name: "macos_wait",
          arguments: {
            conditions: [{ kind: "file", path: cancelMarker, state: "exists" }],
            timeoutMs: 10000,
          },
        },
        { timeout: 15000, signal: controller.signal, onprogress: () => {} },
      )
      .then(
        (result) => ({ result }),
        (error: unknown) => ({ error: String(error) }),
      );
    await eventually(
      async () => reusedNotes.length,
      (count) => count > beforeCancelNotes,
      "cancellable call emitted a real progress frame",
    );
    const cancelCount = async () =>
      (await readFile(trace, "utf8").catch(() => ""))
        .split("\n")
        .filter((line) =>
          line.includes('"event":"mcp_progress_cancel_observed"'),
        ).length;
    const waitSpansEnded = async () =>
      (await readFile(trace, "utf8").catch(() => ""))
        .split("\n")
        .filter(
          (line) =>
            line.includes('"event":"span_end"') &&
            line.includes('"operation":"mcp.macos_wait"'),
        ).length;
    const priorCancels = await cancelCount();
    const priorWaitSpans = await waitSpansEnded();
    controller.abort();
    const canceled = await cancelling;
    assert("error" in canceled, "SDK observed cancellation");
    await eventually(
      cancelCount,
      (count) => count > priorCancels,
      "server observed token-holder cancellation",
    );
    // Reuse only after the cancelled handler finishes; the token stays reserved until then.
    await eventually(
      waitSpansEnded,
      (count) => count > priorWaitSpans,
      "cancelled macos_wait handler finished",
    );
    const afterCancelMarker = resolve(artifact, "reused-after-cancel-ready");
    const beforeReuseNotes = reusedNotes.length;
    mode = "reuse";
    timer = setTimeout(() => {
      void writeFile(afterCancelMarker, "ready\n");
    }, 1800);
    const afterCancel = await client.callTool(
      {
        name: "macos_wait",
        arguments: {
          conditions: [
            { kind: "file", path: afterCancelMarker, state: "exists" },
          ],
          timeoutMs: 5000,
        },
      },
      { timeout: 10000, onprogress: () => {} },
    );
    assert.notEqual(afterCancel.isError, true);
    assert(
      reusedNotes
        .slice(beforeReuseNotes)
        .some((message) => message.startsWith("macos_wait:")),
      "token released after canceled handler drained",
    );
    return { firstNotes, duplicateNotes, otherNotes, reusedNotes, canceled };
  } finally {
    if (timer) clearTimeout(timer);
    transport.send = originalSend;
    transport.onmessage = originalMessage;
    await peer.close().catch(() => {});
  }
}
