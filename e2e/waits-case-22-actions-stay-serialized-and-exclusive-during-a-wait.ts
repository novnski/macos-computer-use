import assert from "node:assert/strict";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario22(suiteContext: {
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  event: typeof import("./waits.js").event;
  observeReady: (
    client?: Client,
    app?: string,
  ) => Promise<{ observationId: string; elementId: string }>;
  watcher: typeof import("./waits.js").watcher;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  dir: typeof import("./waits.js").dir;
  launchFixture: typeof import("./waits.js").launchFixture;
  pids: typeof import("./waits.js").pids;
}) {
  const { command, state, event, observeReady, call, target, condition } =
    suiteContext;

  // The other client acts on a second fixture process. The engine keeps one live observation
  // per app for every session (docs/features/tool-loop.md), so its observation of the same app
  // would retire this client's batch authority before the batch starts. The action lock is per
  // user and covers every app, so a refusal there still proves the batch holds it.
  const otherState = resolve(suiteContext.dir, "exclusive.json");
  const otherPid = await suiteContext.launchFixture(otherState);
  suiteContext.pids.push(otherPid);
  const added = Date.now();
  await command(state, "add_button", 0);
  await command(otherState, "add_button", 0);
  await event(state, "add_button", added);
  await event(otherState, "add_button", added);
  try {
    const forOther = await observeReady(suiteContext.watcher, String(otherPid));
    const forBatch = await observeReady();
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
    }).then((result) => ({ result, at: Date.now() }));
    await Bun.sleep(400);
    // Another client's action is refused while it runs, as before.
    const other = await call(suiteContext.watcher, "macos_click", forOther);
    // The same client's read is answered while its batch still runs: each request has its own
    // engine connection, and only actions take the lock (docs/features/waits.md).
    const queuedSent = Date.now();
    const queued = await call(suiteContext.main, "macos_feedback");
    const queuedAt = Date.now();
    const { result: batchResult, at: batchAt } = await batch;
    const batchMs = batchAt - batchStarted;
    const wait = await waiting;
    // Every outcome is collected first, so one failure reports all of them.
    const detail = JSON.stringify({
      other: { ok: other.ok, error: other.error, ms: other.ms },
      queued: {
        ok: queued.ok,
        error: queued.error,
        replyMs: queuedAt - queuedSent,
      },
      batch: {
        ok: batchResult.ok,
        error: batchResult.error,
        ms: batchMs,
        text: batchResult.text?.slice(0, 600),
      },
      wait: { ok: wait.ok, error: wait.error?.code, ms: wait.ms },
    });
    assert.equal(other.error?.code, "action_busy", detail);
    assert.equal(queued.ok, true, detail);
    assert.ok(queuedAt < batchAt, detail);
    assert.equal(batchResult.ok, true, detail);
    assert.ok(batchMs >= 1500 && batchMs < 3000, detail);
    assert.equal(wait.error?.code, "wait_timeout", detail);
    return {
      otherClient: other.error?.code,
      holder: other.error?.details,
      queuedReplyMs: queuedAt - queuedSent,
      batchMs,
      waitMs: wait.ms,
      waitsDuringQueued: queued.data.waits,
    };
  } finally {
    await command(state, "remove_button", 0);
    await command(otherState, "quit", 0);
  }
}
