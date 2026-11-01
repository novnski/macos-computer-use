import assert from "node:assert/strict";
export async function scenario2(suiteContext: {
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { call, target, condition } = suiteContext;

  const result = await call(suiteContext.main, "macos_wait", {
    app: target(),
    conditions: condition({
      kind: "element",
      state: "appears",
      match: { role: "AXButton", title: "Proceed" },
    }),
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.data.trigger, "initial");
  assert.ok(result.data.elapsedMs < 1500, String(result.data.elapsedMs));
  assert.ok(result.data.observation?.observationId, "fresh observation");
  return { elapsedMs: result.data.elapsedMs, clientMs: result.ms };
}
