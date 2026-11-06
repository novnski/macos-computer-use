import assert from "node:assert/strict";
import type { Json } from "./batch.js";
export async function scenario1(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  countLabel: typeof import("./batch.js").countLabel;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  center: typeof import("./batch.js").center;
  ok: typeof import("./batch.js").ok;
  writeImage: typeof import("./batch.js").writeImage;
  events: typeof import("./batch.js").events;
  eventually: typeof import("./batch.js").eventually;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    countLabel,
    call,
    app,
    center,
    ok,
    writeImage,
    events,
    eventually,
  } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const noop = element(observation, "AXButton", "No-op");
  const field = element(observation, "AXTextField");
  const slider = element(observation, "AXSlider");
  const lines = element(observation, "AXScrollArea");
  const label = countLabel(observation);
  const sliderPoint = (fraction: number) => ({
    x: slider.bounds.x + slider.bounds.width * fraction,
    y: slider.bounds.y + slider.bounds.height / 2,
  });
  const from = sliderPoint(0.2);
  const to = sliderPoint(0.8);
  const before = Date.now();
  const result = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      {
        type: "click",
        elementId: increment.elementId,
        expect: {
          elementId: label.elementId,
          value: `Count: ${start.count + 1}`,
        },
      },
      {
        type: "type_text",
        text: "Ada",
        expect: { elementId: field.elementId, value: "Ada" },
      },
      // A background arrow key's caret move lands after the action returns, which the
      // light default check does not wait for (docs/features/batch.md item 15f).
      { type: "press_key", key: "left", effect: "full" },
      { type: "wait", ms: 100 },
      { type: "capture" },
      { type: "scroll", ...center(lines), direction: "down", amount: 300 },
      { type: "drag", x: from.x, y: from.y, to_x: to.x, to_y: to.y },
      {
        type: "set_value",
        elementId: field.elementId,
        text: "Ada Lovelace",
      },
      { type: "click", elementId: noop.elementId },
    ],
    finalCapture: true,
  });
  ok(result, "batch");
  // Content only, so clients that read only structuredContent (Codex) still get the images.
  assert.equal(
    result.structured,
    false,
    "macos_batch sets no structuredContent",
  );
  const data = result.data;
  assert.equal(data.status, "completed");
  assert.deepEqual(
    data.steps.map((step: Json) => step.status),
    [
      "dispatched",
      "dispatched",
      "dispatched",
      "waited",
      "captured",
      "dispatched",
      "dispatched",
      "dispatched",
      "dispatched",
    ],
  );
  const effects = data.steps.map((step: Json) => step.effect?.kind ?? null);
  assert.equal(effects[0], "changed", JSON.stringify(data.steps[0].effect));
  assert.ok(data.steps[0].effect.summary.includes(`Count: ${start.count}`));
  assert.ok(data.steps[0].effect.summary.includes(`Count: ${start.count + 1}`));
  assert.ok(data.steps[0].effect.summary.length <= 160);
  assert.ok(!/[\r\n\u2028\u2029]/.test(data.steps[0].effect.summary));
  assert.ok(
    data.steps[0].effect.details?.changes?.values?.some(
      (change: Json) =>
        change.elementId === label.elementId &&
        change.from === `Count: ${start.count}` &&
        change.to === `Count: ${start.count + 1}`,
    ),
  );
  assert.equal(data.steps[0].expectation.result, "met");
  assert.equal(effects[1], "changed", JSON.stringify(data.steps[1].effect));
  assert.equal(data.steps[1].expectation.result, "met");
  assert.equal(effects[2], "changed", JSON.stringify(data.steps[2].effect));
  assert.equal(effects[5], "changed", JSON.stringify(data.steps[5].effect));
  assert.equal(effects[6], "changed", JSON.stringify(data.steps[6].effect));
  assert.equal(effects[7], "changed", JSON.stringify(data.steps[7].effect));
  assert.equal(
    effects[8],
    "no_visible_change",
    JSON.stringify(data.steps[8].effect),
  );
  // Two captures: the mid-batch one and the final one, each paired with an image.
  assert.equal(result.images.length, 2);
  const mid = data.steps[4];
  assert.equal(mid.observationValid, false);
  assert.equal(mid.capture.coherence.mode, "validated_before_after");
  assert.equal(
    mid.capture.screenshot.contentIndex,
    result.content?.findIndex((item) => item.type === "image"),
  );
  assert.equal(
    result.content?.[mid.capture.screenshot.contentIndex]?.type,
    "image",
  );
  assert.equal(
    result.content?.[mid.capture.screenshot.contentIndex]?.data,
    result.images[0].data,
  );
  assert.equal(
    result.content?.[data.finalCapture.screenshot.contentIndex]?.type,
    "image",
  );
  assert.equal(
    result.content?.[data.finalCapture.screenshot.contentIndex]?.data,
    result.images[1].data,
  );
  assert.ok(data.finalCapture.observationId);
  assert.equal(data.observationId, data.finalCapture.observationId);
  assert.equal(data.requiresObservation, false);
  await writeImage("success-mid.png", result.images[0].data);
  await writeImage("success-final.png", result.images[1].data);
  // The fixture received each step.
  const after = await readState();
  assert.equal(after.count, start.count + 1);
  assert.equal(after.name, "Ada Lovelace");
  assert.ok(after.slider > 50, `slider moved to ${after.slider}`);
  assert.equal(events(after, "noop", before).length, 1);
  // The authorizing observation is consumed, and its refusal names the batch's ID; the
  // replaced mid-batch capture leaves out its ID (881123b1 clicked with one; section 12b).
  assert.equal(mid.capture.observationId, undefined);
  const reused = await call("macos_click", {
    observationId: observation.observationId,
    elementId: increment.elementId,
  });
  assert.equal(reused.error?.code, "stale_observation", JSON.stringify(reused));
  // The Rust store tracks the owner-bound published ID, not which tool returned it, so the
  // refusal names the ID without the retired "earlier macos_batch" wording (docs/features/batch.md 18).
  const refusal = reused.error?.message ?? "";
  assert.ok(refusal.includes(data.observationId), refusal);
  assert.match(refusal, /no longer usable/);
  assert.match(refusal, /do not replay/);
  assert.equal(reused.error?.details?.replay, false);
  assert.equal(
    (await readState()).count,
    after.count,
    "the refusal sent nothing",
  );
  const next = await call("macos_click", {
    observationId: data.observationId,
    elementId: increment.elementId,
  });
  ok(next, "click with the final capture's observation");
  assert.equal(next.data.effect.kind, "changed");
  await eventually(
    readState,
    (value) => value.count === start.count + 2,
    "click after batch",
  );
  return {
    elapsedMs: data.elapsedMs,
    effects: data.steps.map((step: Json) => ({
      index: step.index,
      type: step.type,
      status: step.status,
      effect: step.effect?.kind,
      summary: step.effect?.summary,
      expectation: step.expectation?.result,
      elapsedMs: step.elapsedMs,
    })),
  };
}
