import assert from "node:assert/strict";
export async function scenario6(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  element: typeof import("./batch.js").element;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
}) {
  const { reset, readState, observe, call, element, ok, eventually } =
    suiteContext;

  await reset();
  const start = await readState();
  let observation = await observe();
  const changed = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Increment").elementId,
  });
  ok(changed, "increment");
  assert.equal(
    changed.data.effect.kind,
    "changed",
    JSON.stringify(changed.data.effect),
  );
  assert.match(
    changed.data.effect.summary,
    new RegExp(`Count: ${start.count + 1}`),
  );
  assert.ok(changed.data.effect.summary.includes(`Count: ${start.count}`));
  await eventually(
    readState,
    (value) => value.count === start.count + 1,
    "increment reached fixture",
  );
  observation = await observe();
  const quiet = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "No-op").elementId,
  });
  ok(quiet, "no-op");
  assert.equal(
    quiet.data.effect.kind,
    "no_visible_change",
    JSON.stringify(quiet.data.effect),
  );
  // Compact by default: kind and a one-line summary; details only with effect: "full".
  for (const effect of [changed.data.effect, quiet.data.effect]) {
    assert.deepEqual(Object.keys(effect).sort(), ["kind", "summary"]);
    assert.ok(effect.summary.length <= 160 && !effect.summary.includes("\n"));
  }
  observation = await observe();
  const full = await call("macos_click", {
    observationId: observation.observationId,
    elementId: element(observation, "AXButton", "Increment").elementId,
    effect: "full",
  });
  ok(full, "full effect");
  assert.equal(full.data.effect.kind, "changed");
  assert.ok(
    full.data.effect.details?.changes?.values?.length,
    JSON.stringify(full.data.effect),
  );
  const values = full.data.effect.details.changes.values;
  assert.ok(values.length <= 8, "value differences are bounded");
  assert.ok(
    values.some(
      (change: { role?: string; from?: unknown; to?: unknown }) =>
        change.role === "AXStaticText" &&
        change.from === `Count: ${start.count + 1}` &&
        change.to === `Count: ${start.count + 2}`,
    ),
  );
  assert.ok(
    full.data.effect.summary.length <= 160 &&
      !/[\r\n\u2028\u2029]/.test(full.data.effect.summary),
  );
  await eventually(
    readState,
    (value) => value.count === start.count + 2,
    "full-effect increment reached fixture",
  );
  // A canvas click changes pixels that accessibility cannot see: unknown, never "no change".
  const beforeCanvas = await observe();
  // The canvas (no accessibility element) sits between the slider and the scroll area.
  const slider = element(beforeCanvas, "AXSlider");
  const scroll = element(beforeCanvas, "AXScrollArea");
  const canvasCenter = {
    x: slider.bounds.x + 120,
    y: (slider.bounds.y + slider.bounds.height + scroll.bounds.y) / 2,
  };
  const dotsBefore = (await readState()).canvasDots;
  const opaque = await call("macos_click", {
    observationId: beforeCanvas.observationId,
    ...canvasCenter,
  });
  ok(opaque, "canvas click");
  assert.equal(
    opaque.data.effect.kind,
    "unknown",
    JSON.stringify(opaque.data.effect),
  );
  const after = await eventually(
    readState,
    (value) => value.canvasDots === dotsBefore + 1,
    "canvas click delivered",
  );
  return {
    changed: changed.data.effect,
    full: full.data.effect,
    noVisibleChange: quiet.data.effect,
    unknown: opaque.data.effect,
    canvasDots: after.canvasDots,
  };
}
