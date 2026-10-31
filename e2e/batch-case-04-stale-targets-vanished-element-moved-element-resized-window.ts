import assert from "node:assert/strict";
export async function scenario4(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  center: typeof import("./batch.js").center;
}) {
  const { reset, observe, element, call, app, readState, events, center } =
    suiteContext;

  await reset();
  const results: Record<string, unknown> = {};
  for (const [label, trigger, reason] of [
    ["vanished", "Remove target", "vanished"],
    ["moved", "Shift target", "moved"],
  ] as const) {
    await reset();
    const startedAt = Date.now();
    const observation = await observe();
    const target = element(observation, "AXButton", "Target");
    const result = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        {
          type: "click",
          elementId: element(observation, "AXButton", trigger).elementId,
        },
        { type: "click", elementId: target.elementId },
      ],
    });
    assert.equal(
      result.error?.code,
      "stale_target",
      `${label}: ${JSON.stringify(result.error)}`,
    );
    assert.equal(result.error?.details?.reason, reason);
    assert.equal(result.data.steps[1].status, "failed");
    await Bun.sleep(300);
    const after = await readState();
    assert.equal(
      events(after, "target_pressed", startedAt).length,
      0,
      "the stale target was never pressed",
    );
    assert.equal(events(after, "target_clicked", startedAt).length, 0);
    results[label] = result.error;
  }
  // Coordinates planned against the observed window are refused after the window resized.
  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const grown = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      {
        type: "click",
        elementId: element(observation, "AXButton", "Grow window").elementId,
      },
      { type: "click", ...center(increment) },
    ],
  });
  assert.equal(grown.error?.code, "stale_target", JSON.stringify(grown.error));
  assert.equal(grown.error?.details?.reason, "window_moved");
  await Bun.sleep(300);
  assert.equal(
    (await readState()).count,
    start.count,
    "the coordinate click never ran",
  );
  results.window = grown.error;
  return results;
}
