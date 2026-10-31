import assert from "node:assert/strict";
export async function scenario10(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  element: typeof import("./batch.js").element;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
}) {
  const { reset, observe, call, element, ok, eventually, readState, events } =
    suiteContext;

  await reset();
  const startedAt = Date.now();
  const observation = await observe();
  const slow = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Slow press").elementId,
  });
  ok(slow, "late press");
  assert.match(String(slow.data.message), /-25204/);
  assert.equal(slow.data.observationId, undefined, "no ID after a late press");
  await eventually(
    readState,
    (value) => events(value, "slow_pressed", startedAt).length === 1,
    "the late press landed once",
    15000,
  );
  return { result: slow.data };
}
