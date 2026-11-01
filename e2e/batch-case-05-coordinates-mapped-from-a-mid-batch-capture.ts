import assert from "node:assert/strict";
export async function scenario5(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
  writeImage: typeof import("./batch.js").writeImage;
  decodePng: typeof import("./batch.js").decodePng;
  magentaBox: typeof import("./batch.js").magentaBox;
  center: typeof import("./batch.js").center;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
}) {
  const {
    reset,
    observe,
    element,
    call,
    app,
    ok,
    writeImage,
    decodePng,
    magentaBox,
    center,
    eventually,
    readState,
    events,
  } = suiteContext;

  await reset();
  const observation = await observe();
  const target = element(observation, "AXButton", "Target");
  const result = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      {
        type: "click",
        elementId: element(observation, "AXButton", "Shift target").elementId,
      },
      { type: "capture" },
      {
        type: "click",
        elementId: element(observation, "AXButton", "No-op").elementId,
      },
    ],
    finalCapture: true,
  });
  ok(result, "batch");
  const mid = result.data.steps[1].capture;
  assert.equal(result.data.steps[1].observationValid, false);
  assert.equal(mid.coherence?.mode, "validated_before_after");
  const image = Buffer.from(result.images[0].data, "base64");
  await writeImage("mapping-mid.png", result.images[0].data);
  const png = decodePng(image);
  assert.equal(png.width, mid.screenshot.pixelWidth);
  const box = magentaBox(png);
  // Pixel → screen point through the capture's own geometry.
  const scale = mid.screenshot.pixelWidth / mid.screenshot.bounds.width;
  const mapped = {
    x: mid.screenshot.bounds.x + (box.minX + box.maxX) / 2 / scale,
    y: mid.screenshot.bounds.y + (box.minY + box.maxY) / 2 / scale,
  };
  // The capture's observation agrees with its image, and the target moved since the batch's observation.
  assert.equal(
    mid.observationId,
    undefined,
    "retired capture has no action authority",
  );
  const inCapture = element(mid, "AXButton", "Target");
  assert.equal(typeof inCapture.elementId, "string");
  assert.ok(inCapture.bounds, "retired capture retains public geometry");
  assert.ok(
    Math.abs(center(inCapture).x - mapped.x) < 3 &&
      Math.abs(center(inCapture).y - mapped.y) < 3,
    `image and observation disagree: ${JSON.stringify({ mapped, element: inCapture.bounds })}`,
  );
  assert.ok(
    center(inCapture).x - center(target).x > 60,
    "the target moved right",
  );
  // The final capture shows the same window geometry, so the mapped point is still valid.
  const final = result.data.finalCapture;
  assert.equal(final.coherence?.mode, "validated_before_after");
  assert.deepEqual(final.screenshot.bounds, mid.screenshot.bounds);
  const before = Date.now();
  const click = await call("macos_click", {
    observationId: result.data.observationId,
    x: mapped.x,
    y: mapped.y,
  });
  ok(click, "coordinate click");
  const after = await eventually(
    readState,
    (value) => events(value, "target_clicked", before).length === 1,
    "target clicked at the mapped point",
  );
  return {
    box,
    scale,
    mapped,
    targetBefore: target.bounds,
    targetInCapture: inCapture.bounds,
    fixturePoint: events(after, "target_clicked", before)[0],
    clickEffect: click.data.effect,
  };
}
