import assert from "node:assert/strict";
import type { Json } from "./batch.js";
export async function scenario14(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  element: typeof import("./batch.js").element;
  countLabel: typeof import("./batch.js").countLabel;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
  app: typeof import("./batch.js").app;
}) {
  const {
    reset,
    readState,
    observe,
    call,
    element,
    countLabel,
    ok,
    eventually,
    app,
  } = suiteContext;

  await reset();
  const start = await readState();
  const results: Record<string, unknown> = {};
  // met: an observed element's value.
  let observation = await observe();
  const met = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Increment").elementId,
    expect: {
      elementId: countLabel(observation).elementId,
      value: `Count: ${start.count + 1}`,
    },
  });
  ok(met, "met");
  assert.equal(
    met.data.expectation.result,
    "met",
    JSON.stringify(met.data.expectation),
  );
  results.elementMet = met.data.expectation;
  // unmet: the panel opens 600 ms later; timeoutMs 0 checks once after the settle.
  observation = await observe();
  const unmet = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Open panel").elementId,
    expect: { window: { title: "Batch Panel" } },
  });
  ok(unmet, "unmet");
  assert.equal(
    unmet.data.expectation.result,
    "unmet",
    JSON.stringify(unmet.data.expectation),
  );
  results.windowUnmet = unmet.data.expectation;
  await eventually(readState, (value) => value.panelOpen, "panel opened later");
  await reset();
  // met: a macos_wait edge condition whose baseline was taken before the action.
  observation = await observe();
  const created = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Open panel").elementId,
    expect: { wait: { kind: "window", event: "created" }, timeoutMs: 3000 },
  });
  ok(created, "wait met");
  assert.equal(
    created.data.expectation.result,
    "met",
    JSON.stringify(created.data.expectation),
  );
  assert.ok(
    created.data.expectation.elapsedMs >= 200,
    "matched only once the panel opened",
  );
  results.waitMet = created.data.expectation;
  await reset();
  // timeout: nothing ever shows that title.
  observation = await observe();
  const timeout = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "No-op").elementId,
    expect: {
      wait: {
        kind: "element",
        state: "appears",
        match: { title: "Never shown" },
      },
      timeoutMs: 600,
    },
  });
  ok(timeout, "timeout");
  assert.equal(
    timeout.data.expectation.result,
    "timeout",
    JSON.stringify(timeout.data.expectation),
  );
  assert.ok(timeout.data.expectation.elapsedMs >= 550, "waited the timeout");
  results.waitTimeout = timeout.data.expectation;
  // Level conditions count only after the action: the target existed before, not after.
  observation = await observe();
  const level = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Remove target").elementId,
    expect: {
      wait: {
        kind: "element",
        state: "appears",
        match: { role: "AXButton", title: "Target" },
      },
    },
  });
  ok(level, "level");
  assert.equal(
    level.data.expectation.result,
    "unmet",
    JSON.stringify(level.data.expectation),
  );
  results.levelAfterAction = level.data.expectation;
  await reset();
  // gone: an element expectation by identity.
  observation = await observe();
  const gone = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Remove target").elementId,
    expect: {
      elementId: element(observation, "AXButton", "Target").elementId,
      state: "gone",
    },
  });
  ok(gone, "gone");
  assert.equal(
    gone.data.expectation.result,
    "met",
    JSON.stringify(gone.data.expectation),
  );
  results.goneMet = gone.data.expectation;
  await reset();
  // In a batch an unmet expectation stops it.
  const before = await readState();
  observation = await observe();
  const batch = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      {
        type: "click",
        elementId: element(observation, "AXButton", "Open panel").elementId,
        expect: { window: { title: "Batch Panel" } },
      },
      {
        type: "click",
        elementId: element(observation, "AXButton", "Increment").elementId,
      },
    ],
  });
  assert.equal(
    batch.error?.code,
    "expectation_unmet",
    JSON.stringify(batch.error),
  );
  assert.deepEqual(
    batch.data.steps.map((step: Json) => step.status),
    ["dispatched", "not_executed"],
  );
  await Bun.sleep(800);
  assert.equal(
    (await readState()).count,
    before.count,
    "the step after the unmet expectation never ran",
  );
  results.batchStop = batch.error;
  // Every expectation wait released its resources.
  const feedback = await call("macos_feedback");
  const waits = feedback.data.waits;
  assert.equal(waits.active, 0, JSON.stringify(waits));
  for (const key of [
    "axObservers",
    "axRegistrations",
    "workspaceObservers",
    "screenStreams",
    "fileSources",
  ])
    assert.equal(waits[key], 0, `${key}: ${JSON.stringify(waits)}`);
  results.waits = waits;
  return results;
}
