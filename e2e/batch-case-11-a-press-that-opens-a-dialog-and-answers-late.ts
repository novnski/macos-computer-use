import assert from "node:assert/strict";
import type { Json } from "./batch.js";
export async function scenario11(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  element: typeof import("./batch.js").element;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  app: typeof import("./batch.js").app;
}) {
  const {
    reset,
    observe,
    call,
    element,
    ok,
    eventually,
    readState,
    events,
    app,
  } = suiteContext;

  await reset();
  const startedAt = Date.now();
  let observation = await observe();
  const pressed = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Dialog press").elementId,
  });
  ok(pressed, "late press");
  assert.match(String(pressed.data.message), /-25204/);
  assert.match(String(pressed.data.message), /unconfirmed/);
  const lines = (pressed.data.elements ?? []) as string[];
  const dismissLine = lines.find((line) =>
    line.includes('AXButton "Dismiss dialog"'),
  );
  assert.ok(
    typeof pressed.data.observationId === "string" && dismissLine,
    JSON.stringify(pressed.data),
  );
  const dismissed = await call("macos_click", {
    observationId: String(pressed.data.observationId),
    elementId: dismissLine.match(/\[([^\]]+)\]/)?.[1],
  });
  ok(dismissed, "dismiss the dialog with the returned observation");
  await eventually(
    readState,
    (value) =>
      !value.dialogOpen &&
      events(value, "dialog_press_returned", startedAt).length === 1,
    "dialog dismissed",
  );
  await reset();
  const batchStarted = Date.now();
  const start = await readState();
  observation = await observe();
  const batch = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      {
        type: "click",
        elementId: element(observation, "AXButton", "Dialog press").elementId,
      },
      {
        type: "click",
        elementId: element(observation, "AXButton", "Increment").elementId,
      },
    ],
    finalCapture: true,
  });
  ok(batch, "a batch with a late press is not an error");
  assert.equal(batch.data.status, "unconfirmed", JSON.stringify(batch.data));
  assert.equal(batch.data.steps[0].status, "dispatched");
  assert.equal(batch.data.steps[1].status, "not_executed");
  assert.equal(batch.data.observationId, batch.data.finalCapture.observationId);
  const dialogButton = (batch.data.finalCapture.elements as Json[]).find(
    (item) => item.role === "AXButton" && item.title === "Dismiss dialog",
  );
  assert.ok(dialogButton, "the final capture shows the dialog");
  ok(
    await call("macos_click", {
      observationId: batch.data.observationId,
      elementId: dialogButton.elementId,
    }),
    "dismiss with the final capture's observation",
  );
  const after = await eventually(
    readState,
    (value) =>
      !value.dialogOpen &&
      events(value, "dialog_press_returned", batchStarted).length === 1,
    "dialog dismissed after the batch",
  );
  assert.equal(
    after.count,
    start.count,
    "the step after the late press did not run",
  );
  return { single: pressed.data.message, batch: batch.data.message };
}
