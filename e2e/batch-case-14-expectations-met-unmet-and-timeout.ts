import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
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
  dir: typeof import("./batch.js").dir;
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
    dir,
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
  // Unmet is an impossible window title. The real panel may appear during Rust's
  // adaptive settle, so verify that separate fixture effect without assuming its timing.
  observation = await observe();
  const unmet = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Open panel").elementId,
    expect: { window: { title: "Never shown" } },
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
  // met: the edge baseline is taken before input. The action's adaptive settle may
  // already include the fixture delay, so measure the independent fixture events.
  const beforeCreated = await readState();
  observation = await observe();
  const createdStartedAt = Date.now();
  const created = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Open panel").elementId,
    expect: { wait: { kind: "window", event: "created" }, timeoutMs: 3000 },
  });
  const createdReturnedAt = Date.now();
  await writeFile(
    resolve(dir, "batch-window-expectation.json"),
    JSON.stringify(
      { createdStartedAt, createdReturnedAt, response: created, beforeCreated },
      null,
      2,
    ),
  );
  const createdFixture = await eventually(
    readState,
    (value) =>
      value.events
        .slice(beforeCreated.events.length)
        .some((event) => event.name === "panel_opened"),
    "created panel fixture event",
  );
  const edgeEvents = createdFixture.events.slice(beforeCreated.events.length);
  const requested = edgeEvents.filter(
    (event) => event.name === "open_panel_requested",
  );
  const opened = edgeEvents.filter((event) => event.name === "panel_opened");
  const edgeEvidence = {
    createdStartedAt,
    createdReturnedAt,
    expectation: created.data.expectation,
    response: created,
    requested,
    opened,
    fixture: createdFixture,
  };
  await writeFile(
    resolve(dir, "batch-window-expectation.json"),
    JSON.stringify(edgeEvidence, null, 2),
  );
  ok(created, "wait met");
  assert.equal(
    created.data.expectation.result,
    "met",
    JSON.stringify(created.data.expectation),
  );
  assert.equal(requested.length, 1, JSON.stringify(edgeEvents));
  assert.equal(opened.length, 1, JSON.stringify(edgeEvents));
  assert.ok(
    requested[0].at >= createdStartedAt - 20,
    "fixture request belongs to this action",
  );
  assert.ok(
    opened[0].at - requested[0].at >= 550,
    "fixture opened after its real delayed transition",
  );
  assert.ok(
    opened[0].at <= createdReturnedAt + 20,
    "result was not returned before the window opened",
  );
  assert.equal(createdFixture.panelOpen, true);
  results.waitMet = {
    expectation: created.data.expectation,
    requestedAt: requested[0].at,
    openedAt: opened[0].at,
    returnedAt: createdReturnedAt,
  };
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
        expect: { window: { title: "Never shown" } },
      },
      {
        type: "click",
        elementId: element(observation, "AXButton", "Increment").elementId,
      },
    ],
  });
  await writeFile(
    resolve(dir, "batch-window-expectation.json"),
    JSON.stringify({ ...edgeEvidence, batch, before }, null, 2),
  );
  assert.equal(
    batch.error?.code,
    "expectation_unmet",
    JSON.stringify(batch.error),
  );
  assert.deepEqual(
    batch.data.steps.map((step: Json) => step.status),
    ["dispatched", "not_executed"],
  );
  const batchFixture = await eventually(
    readState,
    (value) =>
      value.events
        .slice(before.events.length)
        .some((event) => event.name === "panel_opened"),
    "the actual panel still opened after the unmet expectation",
  );
  const batchEvents = batchFixture.events.slice(before.events.length);
  await writeFile(
    resolve(dir, "batch-window-expectation.json"),
    JSON.stringify({ ...edgeEvidence, batch, before, batchFixture }, null, 2),
  );
  assert.equal(
    batchEvents.filter((event) => event.name === "open_panel_requested").length,
    1,
  );
  assert.equal(
    batchEvents.filter((event) => event.name === "panel_opened").length,
    1,
  );
  await Bun.sleep(300);
  const batchFinal = await readState();
  await writeFile(
    resolve(dir, "batch-window-expectation.json"),
    JSON.stringify(
      {
        ...edgeEvidence,
        batch,
        before,
        batchFixture,
        batchFinal,
      },
      null,
      2,
    ),
  );
  assert.equal(
    batchFinal.count,
    before.count,
    "the step after the unmet expectation never ran",
  );
  results.batchStop = batch.error;
  // Every expectation wait released its resources.
  const feedback = await call("macos_feedback");
  const waits = feedback.data.waits;
  assert.ok(
    waits,
    `macos_feedback reports no waits (docs/features/waits.md); keys: ${Object.keys(feedback.data).join()}`,
  );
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
