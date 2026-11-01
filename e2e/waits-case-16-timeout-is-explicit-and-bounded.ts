import assert from "node:assert/strict";
export async function scenario16(suiteContext: {
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
}) {
  const { call, target, condition } = suiteContext;

  const result = await call(suiteContext.main, "macos_wait", {
    app: target(),
    timeoutMs: 800,
    conditions: condition({
      kind: "element",
      state: "appears",
      match: { title: "Never shown" },
    }),
  });
  assert.equal(result.error?.code, "wait_timeout");
  assert.equal(result.error?.details?.conditions?.[0]?.holds, false);
  assert.equal(result.error?.details?.conditions?.[0]?.detail?.matches, 0);
  assert.ok(result.ms >= 780 && result.ms < 3000, String(result.ms));
  return { clientMs: result.ms, message: result.error?.message };
}
