import assert from "node:assert/strict";
export async function scenario23(suiteContext: {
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
  await waitsIdle();
  const pending = call(suiteContext.main, "macos_wait", {
    app: target(),
    timeoutMs: 20000,
    conditions: condition({
      kind: "element",
      state: "appears",
      match: { title: "Never shown" },
    }),
  });
  await waitRegistered();
  const during = (await call(suiteContext.watcher, "macos_feedback")).data
    .waits;
  assert.equal(during.sessionActive, 0, "watcher session has no wait");
  assert.equal(during.active, 1, JSON.stringify(during));
  const endedAt = Date.now();
  const ended = await call(suiteContext.main, "turn_ended");
  const result = await pending;
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  assert.equal(
    result.error?.code,
    "wait_cancelled",
    JSON.stringify(result.error),
  );
  assert.ok(result.ms < 4000, String(result.ms));
  assert.equal(
    await cancelledTotal(),
    before + 1,
    "native wait counted as cancelled",
  );
  return {
    waitMs: result.ms,
    turnEndedMs: ended.ms,
    cancelToReplyMs: Date.now() - endedAt,
    during,
  };
}
