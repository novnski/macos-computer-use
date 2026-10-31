import assert from "node:assert/strict";
import type { Json } from "./waits.js";
export async function scenario24(suiteContext: {
  cancelledTotal: () => Promise<number>;
  waitsIdle: typeof import("./waits.js").waitsIdle;
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  waitRegistered: typeof import("./waits.js").waitRegistered;
  watcher: typeof import("./waits.js").watcher;
}) {
  const { cancelledTotal, waitsIdle, call, target, condition, waitRegistered } =
    suiteContext;

  const before = await cancelledTotal();
  const controller = new AbortController();
  await waitsIdle();
  const pending = call(
    suiteContext.main,
    "macos_wait",
    {
      app: target(),
      timeoutMs: 20000,
      conditions: condition({
        kind: "element",
        state: "appears",
        match: { title: "Never shown" },
      }),
    },
    { signal: controller.signal },
  ).then(
    (value) => ({ resolved: value }),
    (error) => ({ rejected: String(error) }),
  );
  await waitRegistered();
  const during = (await call(suiteContext.watcher, "macos_feedback")).data
    .waits;
  assert.equal(during.active, 1, JSON.stringify(during));
  const abortedAt = Date.now();
  controller.abort();
  const outcome = await pending;
  assert.ok("rejected" in outcome, JSON.stringify(outcome).slice(0, 300));
  let waits: Record<string, Json> = {};
  while (Date.now() - abortedAt < 4000) {
    waits = (await call(suiteContext.watcher, "macos_feedback")).data.waits;
    if (waits.active === 0) break;
    await Bun.sleep(50);
  }
  const clearedWithinMs = Date.now() - abortedAt;
  assert.equal(waits.active, 0, JSON.stringify(waits));
  assert.ok(clearedWithinMs < 3000, String(clearedWithinMs));
  assert.equal(Number(waits.totals.cancelled ?? 0), before + 1);
  return { outcome, during, clearedWithinMs };
}
