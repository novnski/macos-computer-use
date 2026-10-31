import assert from "node:assert/strict";
export async function scenario17(suiteContext: {
  timed: typeof import("./waits.js").timed;
  target: typeof import("./waits.js").target;
  condition: typeof import("./waits.js").condition;
  event: typeof import("./waits.js").event;
  state: typeof import("./waits.js").state;
}) {
  const { timed, target, condition, event, state } = suiteContext;

  const { row, result } = await timed(
    "notResponding",
    ["hang", 2500, 600],
    "hang_start",
    {
      app: target(),
      timeoutMs: 8000,
      conditions: condition({
        kind: "app",
        event: "notResponding",
        thresholdMs: 800,
      }),
    },
  );
  assert.equal(result.data.observationSkipped, "app_not_responding");
  await event(state, "hang_end", Date.now() - 10000);
  await Bun.sleep(300);
  return row;
}
