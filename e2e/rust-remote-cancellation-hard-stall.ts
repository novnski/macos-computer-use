// VM-only: a real admitted public click whose actual engine terminal is withheld across cancellation.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Client } from "@modelcontextprotocol/client";
import type { batchFaultProxy } from "./rust-native-batch-fault-proxy.js";
import { eventually } from "./rust-startup-install-wire.js";

type Event = {
  event?: string;
  traceId?: string;
  fields?: { outcome?: string; errorCode?: string };
};

export async function remoteCancellationHardStall(input: {
  client: Client;
  proxy: Awaited<ReturnType<typeof batchFaultProxy>>;
  trace: string;
  observationId: string;
  elementId: string;
  readState: () => Promise<{ count: number }>;
  observe: () => Promise<unknown>;
}) {
  const controller = new AbortController();
  let settled = false;
  const pending = input.client
    .callTool(
      {
        name: "macos_click",
        arguments: {
          observationId: input.observationId,
          elementId: input.elementId,
        },
      },
      { timeout: 30000, signal: controller.signal },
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
  const events = async () =>
    (await readFile(input.trace, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Event];
        } catch {
          return [];
        }
      });
  try {
    const admitted = await eventually(
      async () => ({
        fixture: await input.readState(),
        proxy: { ...input.proxy.receipt },
      }),
      (value) =>
        value.fixture.count === 1 &&
        value.proxy.heldActionTerminals === 1 &&
        value.proxy.actionTerminalHeld,
      "actual click happened and its real engine terminal is held",
      20000,
    );
    assert.equal(
      settled,
      false,
      "MCP call remains pending while its real terminal is held",
    );
    assert.equal(admitted.proxy.actionRequests, 1);
    assert.equal(admitted.proxy.actionRequestIds.length, 1);
    assert.equal(admitted.proxy.actionTerminalFrames, 1);

    const cancelledAt = Date.now();
    controller.abort();
    const clientResult = await pending;
    assert(
      "error" in clientResult,
      "the SDK reported cancellation, not a successful terminal",
    );
    await eventually(
      async () => input.proxy.receipt.blockedCancelIds,
      (ids) => ids.includes(admitted.proxy.actionRequestIds[0]),
      "separate cancel for the actual request was blocked",
      4000,
    );
    const timeoutEvent = await eventually(
      async () =>
        (await events()).find(
          (event) => event.event === "engine_cancellation_wait_expired",
        ),
      (event) => event !== undefined,
      "real server reached the cancellation join deadline",
      15000,
    );
    const elapsedMs = Date.now() - cancelledAt;
    assert(timeoutEvent);
    assert.equal(
      timeoutEvent.fields?.errorCode,
      "engine_cancellation_outcome_unknown",
    );
    assert.equal(timeoutEvent.fields?.outcome, "unknown");
    assert(timeoutEvent.traceId, "the classified event has a request trace");
    assert(
      elapsedMs >= 4800 && elapsedMs < 16000,
      `five-second join deadline observed after ${elapsedMs}ms`,
    );
    assert(
      input.proxy.receipt.actionTerminalHeld,
      "real terminal was still withheld when unknown was logged",
    );
    assert.equal(input.proxy.receipt.releasedActionTerminals, 0);
    assert.equal(
      input.proxy.receipt.actionRequests,
      1,
      "one forwarded action, no automatic replay",
    );
    assert.equal((await input.readState()).count, 1);

    input.proxy.releaseHeldAction();
    assert.equal(input.proxy.receipt.releasedActionTerminals, 1);
    await Bun.sleep(750);
    assert.equal(
      input.proxy.receipt.actionRequests,
      1,
      "release cannot redispatch input",
    );
    const after = await input.readState();
    assert.equal(after.count, 1, "fixture saw exactly one real click");
    assert(
      await input.observe(),
      "fresh observation is available after the uncertain outcome",
    );
    return {
      name: "remote-admitted-action-cancel-hard-stall-unknown-no-replay",
      admitted,
      cancelledAt,
      elapsedMs,
      clientResult,
      timeoutEvent,
      proxy: { ...input.proxy.receipt },
      fixture: after,
    };
  } finally {
    controller.abort();
    input.proxy.releaseHeldAction();
  }
}
