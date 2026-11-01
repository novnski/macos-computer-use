import assert from "node:assert/strict";
export async function scenario4(suiteContext: {
  call: typeof import("./waits.js").call;
  main: typeof import("./waits.js").main;
  readyObservation: string;
  readyElement: string;
  event: typeof import("./waits.js").event;
  state: typeof import("./waits.js").state;
}) {
  const { call, event, state } = suiteContext;

  const before = Date.now();
  const click = await call(suiteContext.main, "macos_click", {
    observationId: suiteContext.readyObservation,
    elementId: suiteContext.readyElement,
  });
  assert.equal(click.ok, true, JSON.stringify(click.error));
  const pressed = await event(state, "ready_pressed", before);
  const reuse = await call(suiteContext.main, "macos_click", {
    observationId: suiteContext.readyObservation,
    elementId: suiteContext.readyElement,
  });
  assert.equal(reuse.error?.code, "stale_observation");
  return { pressedAt: pressed.at, consumedAfterUse: reuse.error?.code };
}
