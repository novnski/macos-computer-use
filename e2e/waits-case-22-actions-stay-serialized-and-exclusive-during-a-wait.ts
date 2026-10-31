import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario22(suiteContext: {
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  event: typeof import("./waits.js").event;
  observeReady: (
    client?: Client,
  ) => Promise<{ observationId: string; elementId: string }>;
  watcher: typeof import("./waits.js").watcher;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { command, state, event, observeReady, call, target, condition } =
    suiteContext;

  const added = Date.now();
  await command(state, "add_button", 0);
  await event(state, "add_button", added);
  try {
    const forBatch = await observeReady();
    const forOther = await observeReady(suiteContext.watcher);
    const waiting = call(suiteContext.main, "macos_wait", {
      app: target(),
      timeoutMs: 4000,
      observe: false,
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Never shown" },
      }),
    });
    await Bun.sleep(200);
    // A batch holds the cross-process action lock for its whole wait step.
    const batchStarted = Date.now();
    const batch = call(suiteContext.main, "macos_batch", {
      app: target(),
      observationId: forBatch.observationId,
      steps: [{ type: "wait", ms: 1500 }],
    });
    await Bun.sleep(400);
    // Another client's action is refused while it runs, as before.
    const other = await call(suiteContext.watcher, "macos_click", forOther);
    // The same client's next request queues behind its batch, not behind its wait.
    const queuedSent = Date.now();
    const queued = await call(suiteContext.main, "macos_feedback");
    const queuedReplyMs = Date.now() - queuedSent;
    const batchResult = await batch;
    const batchMs = Date.now() - batchStarted;
    const wait = await waiting;
    assert.equal(other.error?.code, "action_busy", JSON.stringify(other));
    assert.equal(queued.ok, true, JSON.stringify(queued.error));
    assert.ok(queuedReplyMs >= 700, `queued reply after ${queuedReplyMs} ms`);
    assert.equal(batchResult.ok, true, JSON.stringify(batchResult.error));
    assert.ok(batchMs < 3000, `batch took ${batchMs} ms`);
    assert.equal(wait.error?.code, "wait_timeout", JSON.stringify(wait.error));
    return {
      otherClient: other.error?.code,
      queuedReplyMs,
      batchMs,
      waitMs: wait.ms,
      waitsDuringQueued: queued.data.waits,
    };
  } finally {
    await command(state, "remove_button", 0);
  }
}
