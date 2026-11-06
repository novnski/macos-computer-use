// Real MCP duplicate-token isolation and bounded output-congestion scenarios; VM-only caller.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { batchFaultProxy } from "./rust-native-batch-fault-proxy.js";
import { eventually } from "./rust-startup-install-wire.js";

type Note = { progress: number; total?: number; message?: string };
type ToolResponse = Awaited<ReturnType<Client["callTool"]>>;
type Envelope = {
  ok: boolean;
  error?: { details?: { outcome?: string; replay?: boolean } };
};

/** Stop the verified test child while the proxy queues genuine progress and terminal together. */
export async function coalescedFrames(input: {
  client: Client;
  transport: StdioClientTransport;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  root: string;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
  parse: (response: ToolResponse) => Envelope;
}) {
  const receiverPid = input.transport.pid;
  assert(receiverPid && receiverPid > 0 && receiverPid !== process.pid);
  const command = execFileSync(
    "/bin/ps",
    ["-p", String(receiverPid), "-o", "command="],
    { encoding: "utf8" },
  ).trim();
  assert(
    command.startsWith(resolve(input.root, "dist/mcu-server")),
    "pause only the exact owned MCP child",
  );
  input.proxy.pauseReceiver(receiverPid);
  const notes: unknown[] = [];
  const reply = await input.client.callTool(
    { name: "macos_batch", arguments: input.arguments },
    { timeout: 30000, onprogress: (note) => notes.push(note) },
  );
  assert(
    input.parse(reply).ok,
    "real progress and terminal frames coalesced in one write still finish",
  );
  const state = await input.readState();
  assert.equal(state.count, 2, "each fixture click happened exactly once");
  assert.deepEqual(input.proxy.receipt.requestedProgress, [true]);
  assert(
    input.proxy.receipt.progressFrames >= 1 &&
      input.proxy.receipt.coalescedFrameCount >= 2,
  );
  assert.equal(input.proxy.receipt.coalescedWrites, 1);
  assert.equal(
    input.proxy.receipt.coalescedClosedBeforeResume,
    1,
    "the real proxy peer closed while the MCP child was stopped",
  );
  assert.equal(input.proxy.receipt.receiverPauses, 1);
  assert.equal(input.proxy.receipt.receiverResumes, 1);
  assert.equal(input.proxy.receipt.realCompletedTerminals, 1);
  assert.equal(input.proxy.receipt.batchRequests, 1);
  return {
    name: "coalesced-progress-and-real-terminal",
    proxy: { ...input.proxy.receipt },
    notes,
    fixture: state,
  };
}

/** Real step events cannot renew the original engine transport deadline. */
export async function deadlineDuringProgress(input: {
  client: Client;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
  parse: (response: ToolResponse) => Envelope;
  observe: () => Promise<unknown>;
}) {
  const notes: Note[] = [];
  const started = performance.now();
  const reply = await input.client.callTool(
    { name: "macos_batch", arguments: input.arguments },
    { timeout: 50000, onprogress: (note) => notes.push(note) },
  );
  const elapsedMs = performance.now() - started;
  const body = input.parse(reply);
  assert.equal(
    body.ok,
    false,
    `deadline case completed after ${Math.round(elapsedMs)}ms: ${JSON.stringify(body).slice(0, 700)}`,
  );
  assert.equal(body.error?.details?.outcome, "unknown");
  assert.equal(body.error?.details?.replay, false);
  assert(
    input.proxy.receipt.progressFrames >= 2,
    "multiple genuine engine progress frames preceded timeout",
  );
  assert.equal(
    input.proxy.receipt.heldTerminals,
    1,
    "a real engine terminal was held, not synthesized",
  );
  assert(
    // 15 s base + 9 s click + 3 s waits, then the 5 s allowance and 2 s of socket I/O: about 34 s.
    elapsedMs >= 30000 && elapsedMs < 38000,
    `absolute deadline was not renewed: ${elapsedMs}ms`,
  );
  assert.equal(input.proxy.receipt.batchRequests, 1);
  await Bun.sleep(1500);
  const state = await input.readState();
  assert.equal(
    state.count,
    1,
    "the deadline and the held reply did not replay the click",
  );
  assert(await input.observe(), "fresh observation follows the unknown result");
  return {
    name: "absolute-deadline-survives-real-progress",
    elapsedMs,
    result: body,
    notes,
    proxy: { ...input.proxy.receipt },
    fixture: state,
  };
}

/** Dropping the separate cancel frame still stops work via original-socket EOF. */
export async function cancelBlocked(input: {
  client: Client;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  transport: StdioClientTransport;
  trace: string;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
  observe: () => Promise<unknown>;
}) {
  const controller = new AbortController();
  const notes: Note[] = [];
  const rawNotes: { at: number; message?: string }[] = [];
  let batchId: string | number | undefined,
    aborted = false;
  const send = input.transport.send.bind(input.transport),
    onmessage = input.transport.onmessage;
  input.transport.send = async (message) => {
    const wire = message as unknown as {
      id?: string | number;
      method?: string;
      params?: { name?: string };
    };
    if (wire.method === "tools/call" && wire.params?.name === "macos_batch")
      batchId = wire.id;
    await send(message);
  };
  input.transport.onmessage = (message) => {
    const wire = message as unknown as {
      method?: string;
      params?: { progressToken?: string | number; message?: string };
    };
    if (
      wire.method === "notifications/progress" &&
      wire.params &&
      batchId !== undefined &&
      wire.params.progressToken === batchId
    ) {
      rawNotes.push({ at: Date.now(), message: wire.params.message });
      if (aborted) return; // SDK discards an aborted request's callback; retain the raw readback.
    }
    onmessage?.(message);
  };
  let settled = false;
  const pending = input.client
    .callTool(
      { name: "macos_batch", arguments: input.arguments },
      {
        timeout: 20000,
        signal: controller.signal,
        onprogress: (note) => notes.push(note),
      },
    )
    .then(
      (result) => {
        settled = true;
        return { result };
      },
      (error: unknown) => {
        settled = true;
        return { error: String(error) };
      },
    );
  await eventually(
    async () => ({
      state: await input.readState(),
      wait: rawNotes.some((note) => /\(wait\)/.test(note.message ?? "")),
    }),
    (value) => value.state.count === 1 && value.wait,
    "first real click and wait progress before cancellation",
  );
  assert.equal(
    settled,
    false,
    "batch is still in flight when cancellation is requested",
  );
  const cancelledAt = Date.now();
  aborted = true;
  controller.abort();
  const outcome = await pending;
  await eventually(
    async () => input.proxy.receipt.blockedCancels,
    (count) => count >= 1,
    "separate cancel request blocked",
  );
  await eventually(
    async () => input.proxy.receipt.batchPeerClosedBeforeTerminal,
    (count) => count >= 1,
    "original batch socket closed",
  );
  await Bun.sleep(7500);
  const state = await input.readState();
  assert.equal(state.count, 1, "second click never ran after cancellation");
  assert.equal(input.proxy.receipt.batchRequests, 1, "no redispatch");
  assert.equal(
    input.proxy.receipt.terminalFrames,
    0,
    "cancel observed before terminal",
  );
  assert(await input.observe(), "fresh observation after cancellation");
  await input.client.close();
  const events = (await readFile(input.trace, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event?: string });
  const cancelIndex = events.findIndex(
    (event) => event.event === "mcp_progress_cancel_observed",
  );
  assert(cancelIndex >= 0, "server observed the actual MCP cancellation");
  assert(
    !events
      .slice(cancelIndex + 1)
      .some((event) => event.event === "mcp_progress_frame_started"),
    "no new progress frame began after server-observed cancellation",
  );
  input.transport.send = send;
  input.transport.onmessage = onmessage;
  return {
    name: "cancel-connection-blocked-original-eof-stops-batch",
    outcome,
    notes,
    rawNotes,
    cancelledAt,
    trace: input.trace,
    proxy: { ...input.proxy.receipt },
    fixture: state,
  };
}

/** Wrong correlation on a real wait event closes the call with an unknown outcome. */
export async function wrongProgressId(input: {
  client: Client;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
  parse: (response: ToolResponse) => Envelope;
}) {
  const reply = await input.client.callTool(
    { name: "macos_batch", arguments: input.arguments },
    { timeout: 30000, onprogress: () => {} },
  );
  const body = input.parse(reply);
  assert.equal(body.ok, false);
  assert.equal(body.error?.details?.outcome, "unknown");
  assert.equal(body.error?.details?.replay, false);
  assert.equal(
    input.proxy.receipt.alteredProgressIds,
    1,
    "only a real wait event correlation ID was altered",
  );
  assert.equal(input.proxy.receipt.batchRequests, 1);
  await eventually(
    input.readState,
    (state) => state.count === 1,
    "first real click before altered wait event",
  );
  await Bun.sleep(2500);
  const state = await input.readState();
  assert.equal(
    state.count,
    1,
    "no later click or replay after protocol uncertainty",
  );
  return {
    name: "wrong-progress-id-is-unknown-no-replay",
    result: body,
    proxy: { ...input.proxy.receipt },
    fixture: state,
  };
}

/**
 * A real engine sends a large capture terminal while its peer accepts about 8 KiB per second, so
 * every engine poll makes progress and only the total ten-second terminal budget can end the write.
 */
export async function trickleTerminal(input: {
  client: Client;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  arguments: Record<string, unknown>;
  readState: () => Promise<{ count: number }>;
  parse: (response: ToolResponse) => Envelope;
  observe: () => Promise<unknown>;
}) {
  const started = performance.now();
  const reply = await input.client.callTool(
    { name: "macos_batch", arguments: input.arguments },
    { timeout: 55000, onprogress: () => {} },
  );
  const elapsedMs = performance.now() - started;
  // A delivered terminal is a true success whose large text arrives as a resource link, so check
  // this first: the case proved nothing about the budget if the peer absorbed the whole frame.
  assert.equal(
    input.proxy.receipt.completeTerminalAfterTrickle,
    false,
    `the engine must cut the terminal short; the peer took ${input.proxy.receipt.trickleBytes} bytes`,
  );
  const body = input.parse(reply);
  assert.equal(
    body.ok,
    false,
    "a deliberately incomplete terminal cannot be success",
  );
  assert.equal(body.error?.details?.outcome, "unknown");
  assert.equal(body.error?.details?.replay, false);
  assert.equal(input.proxy.receipt.trickleStarts, 1);
  assert.equal(input.proxy.receipt.trickleReleased, 1);
  assert(
    input.proxy.receipt.trickleReads > 0,
    "the real peer slowly consumed actual engine bytes",
  );
  assert(
    input.proxy.receipt.sawTerminalPrefix,
    "the actual terminal began before EOF",
  );
  assert.equal(
    input.proxy.receipt.completeTerminalAfterTrickle,
    false,
    "terminal frame was cut short, not discarded by the proxy",
  );
  assert(elapsedMs < 50000, "terminal write and peer-close remain bounded");
  assert.equal(input.proxy.receipt.batchRequests, 1);
  assert.equal(
    (await input.readState()).count,
    1,
    "trickle failure did not replay the real click",
  );
  assert(await input.observe(), "fresh observation follows uncertainty");
  return {
    name: "real-trickle-peer-bounded-partial-terminal",
    elapsedMs,
    result: body,
    proxy: { ...input.proxy.receipt },
    fixture: await input.readState(),
  };
}
