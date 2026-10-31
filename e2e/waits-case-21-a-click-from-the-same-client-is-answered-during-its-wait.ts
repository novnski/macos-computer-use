import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario21(suiteContext: {
  command: typeof import("./waits.js").command;
  state: typeof import("./waits.js").state;
  event: typeof import("./waits.js").event;
  observeReady: (
    client?: Client,
  ) => Promise<{ observationId: string; elementId: string }>;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  latencies: typeof import("./waits.js").latencies;
}) {
  const {
    command,
    state,
    event,
    observeReady,
    call,
    target,
    condition,
    latencies,
  } = suiteContext;

  const added = Date.now();
  await command(state, "add_button", 0);
  await event(state, "add_button", added);
  const probes: Record<string, unknown>[] = [];
  try {
    for (let iteration = 0; iteration < 3; iteration++) {
      const ready = await observeReady();
      const started = Date.now();
      const waiting = call(suiteContext.main, "macos_wait", {
        app: target(),
        timeoutMs: 3000,
        observe: false,
        conditions: condition({
          kind: "element",
          state: "valueChanged",
          match: { identifier: "waits.presses" },
        }),
      });
      await Bun.sleep(200);
      const clickSent = Date.now();
      const click = await call(suiteContext.main, "macos_click", ready);
      const clickReplyMs = Date.now() - clickSent;
      const wait = await waiting;
      const waitMs = Date.now() - started;
      const pressed = await event(state, "ready_pressed", clickSent);
      probes.push({
        clickSentMs: clickSent - started,
        clickReplyMs,
        clickOk: click.ok,
        waitMs,
        waitOk: wait.ok,
        waitError: wait.error?.code,
        trigger: wait.data.trigger,
        matchAfterPressMs: wait.ok
          ? Number(wait.data.matchedAtEpochMs) - pressed.at
          : undefined,
      });
    }
    latencies.push({ label: "click during a wait", probes });
    for (const probe of probes) {
      assert.equal(probe.clickOk, true, JSON.stringify(probe));
      // A click alone takes ~0.3 s here; before the fix it was answered after the 3 s wait.
      assert.ok(Number(probe.clickReplyMs) < 2000, JSON.stringify(probe));
      assert.equal(probe.waitOk, true, JSON.stringify(probe));
      assert.ok(Number(probe.waitMs) < 2500, JSON.stringify(probe));
    }
    return { probes };
  } finally {
    await command(state, "remove_button", 0);
  }
}
