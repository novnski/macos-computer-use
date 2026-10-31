import assert from "node:assert/strict";
export async function scenario17(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  cancelWaitMs: typeof import("./batch.js").cancelWaitMs;
  eventually: typeof import("./batch.js").eventually;
  nextStepMs: typeof import("./batch.js").nextStepMs;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    call,
    app,
    cancelWaitMs,
    eventually,
    nextStepMs,
  } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const controller = new AbortController();
  const pending = call(
    "macos_batch",
    {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "click", elementId: increment.elementId },
        { type: "wait", ms: cancelWaitMs },
        { type: "click", elementId: increment.elementId },
      ],
    },
    controller.signal,
  );
  await eventually(
    readState,
    (value) => value.count === start.count + 1,
    "first step ran",
  );
  const firstAt = Date.now();
  await Bun.sleep(300);
  const cancelledAt = Date.now();
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  // Past the wait's end (a quiet period: only time shows a step that never ran).
  await Bun.sleep(
    Math.max(0, firstAt + cancelWaitMs + nextStepMs - Date.now()),
  );
  const after = await readState();
  assert.equal(
    after.count,
    start.count + 1,
    `the step after the cancelled wait never ran: ${JSON.stringify({
      error: result.error,
      resultMs: result.ms,
      incrementsAfterCancelMs: after.events
        .filter(
          (item) => item.name === "increment" && item.at >= cancelledAt - 5000,
        )
        .map((item) => Math.round(item.at - cancelledAt)),
    })}`,
  );
  // The server opens a new native connection for the next request.
  const fresh = await observe();
  assert.ok(fresh.observationId);
  return { error: result.error, checkedAfterMs: Date.now() - cancelledAt };
}
