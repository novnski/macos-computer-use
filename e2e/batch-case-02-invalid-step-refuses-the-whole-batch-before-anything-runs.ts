import assert from "node:assert/strict";
export async function scenario2(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
}) {
  const { reset, readState, observe, element, call, app, ok } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const unknown = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      { type: "click", elementId: "999999" },
    ],
  });
  assert.equal(unknown.error?.code, "unknown_element", JSON.stringify(unknown));
  assert.equal(unknown.error?.details?.index, 1);
  const outside = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      { type: "click", x: -50000, y: -50000 },
    ],
  });
  assert.equal(
    outside.error?.code,
    "outside_app_window",
    JSON.stringify(outside),
  );
  // A lease inside a batch is refused by the schema (strict steps), not silently dropped.
  const lease = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      {
        type: "click",
        elementId: increment.elementId,
        foreground: "lease",
      },
    ],
  });
  assert.equal(lease.ok, false);
  const badExpect = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      {
        type: "click",
        elementId: increment.elementId,
        expect: { elementId: "999999", value: "x" },
      },
    ],
  });
  assert.equal(
    badExpect.error?.code,
    "invalid_expectation",
    JSON.stringify(badExpect),
  );
  assert.equal(badExpect.error?.details?.index, 1);
  await Bun.sleep(300);
  const after = await readState();
  assert.equal(after.count, start.count, "nothing was sent");
  // A refused batch never started: the observation still authorizes one action.
  const single = await call("macos_click", {
    observationId: observation.observationId,
    elementId: increment.elementId,
  });
  ok(single, "observation still valid after a refused batch");
  return {
    unknown: unknown.error,
    outside: outside.error?.code,
    lease: lease.error?.message.slice(0, 200),
    badExpect: badExpect.error?.message,
  };
}
