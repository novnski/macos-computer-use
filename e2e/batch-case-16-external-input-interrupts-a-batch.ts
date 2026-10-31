import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { Json } from "./batch.js";
export async function scenario16(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  eventually: typeof import("./batch.js").eventually;
  injector: typeof import("./batch.js").injector;
  pid: typeof import("./batch.js").pid;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    call,
    app,
    eventually,
    injector,
  } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const pending = call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      { type: "wait", ms: 3000 },
      { type: "click", elementId: increment.elementId },
      { type: "click", elementId: increment.elementId },
    ],
    finalCapture: true,
  });
  await eventually(
    readState,
    (value) => value.count === start.count + 1,
    "first step ran",
  );
  await Bun.sleep(300);
  const injected = spawnSync(injector, [String(suiteContext.pid)], {
    encoding: "utf8",
  });
  assert.equal(injected.status, 0, injected.stderr);
  const result = await pending;
  assert.equal(result.data.status, "stopped");
  assert.ok(
    [
      "user_interaction_active",
      "user_intervention_requires_observation",
    ].includes(result.error?.code ?? ""),
    JSON.stringify(result.error),
  );
  assert.equal(result.data.stoppedAt, 1);
  assert.deepEqual(
    result.data.steps.map((step: Json) => step.status),
    ["dispatched", "failed", "not_executed", "not_executed"],
  );
  assert.equal(
    result.data.finalCapture.skipped,
    result.error?.code,
    "no capture after external input",
  );
  assert.ok(result.ms < 3000, `stopped during the wait (${result.ms} ms)`);
  await Bun.sleep(400);
  assert.equal(
    (await readState()).count,
    start.count + 1,
    "later steps never ran",
  );
  // A fresh read after the quiet period acknowledges the interruption; the next action may run.
  const fresh = await observe();
  assert.equal(fresh.intervention.requiresRequery, false);
  return { error: result.error, ms: result.ms };
}
