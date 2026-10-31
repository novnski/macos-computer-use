import assert from "node:assert/strict";
import type { Json } from "./batch.js";
export async function scenario3(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
}) {
  const { reset, readState, observe, element, call, app } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const result = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      { type: "press_key", key: "cmd+j" },
      { type: "click", elementId: increment.elementId },
      { type: "type_text", text: "never" },
    ],
    finalCapture: true,
  });
  assert.equal(result.ok, false);
  const data = result.data;
  assert.equal(data.status, "stopped");
  assert.equal(data.stoppedAt, 1);
  assert.equal(
    result.error?.code,
    "shortcut_requires_foreground",
    JSON.stringify(result.error),
  );
  assert.deepEqual(
    data.steps.map((step: Json) => step.status),
    // The shortcut was refused before anything was sent: failed, not uncertain.
    ["dispatched", "failed", "not_executed", "not_executed"],
  );
  assert.deepEqual(data.notExecuted, [2, 3]);
  // A refusal leaves the app readable: the final capture still runs and authorizes one action.
  assert.ok(
    data.finalCapture.observationId,
    JSON.stringify(data.finalCapture).slice(0, 300),
  );
  await Bun.sleep(300);
  const after = await readState();
  assert.equal(after.count, start.count + 1, "only the first step ran");
  assert.equal(after.name, "", "the type_text step never ran");
  return {
    error: result.error,
    steps: data.steps.map((step: Json) => step.status),
  };
}
