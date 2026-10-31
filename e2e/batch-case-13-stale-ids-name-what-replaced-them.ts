import assert from "node:assert/strict";
export async function scenario13(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  windowShot: typeof import("./batch.js").windowShot;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
  center: typeof import("./batch.js").center;
  eventually: typeof import("./batch.js").eventually;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    windowShot,
    call,
    ok,
    center,
    eventually,
  } = suiteContext;

  await reset();
  const start = await readState();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const capture = await windowShot();
  const clicked = await call("macos_click", {
    observationId: observation.observationId,
    elementId: increment.elementId,
  });
  ok(clicked, "click with the observation");
  const replaced = await call("macos_click", {
    observationId: capture.captureId,
    x: 5,
    y: 5,
  });
  assert.equal(
    replaced.error?.code,
    "stale_observation",
    JSON.stringify(replaced.error),
  );
  assert.match(
    replaced.error?.message ?? "",
    new RegExp(
      `replaced by a newer observation.*${clicked.data.observationId}`,
    ),
  );
  const unknown = await call("macos_click", {
    observationId: "00000000-0000-4000-8000-000000000000",
    elementId: increment.elementId,
  });
  assert.match(unknown.error?.message ?? "", /not known to this session/);
  // Points passed with a captureId: the refusal names the pixel they are in the image, and the
  // capture still authorizes the click.
  const image = await windowShot();
  const scale = image.pixelWidth / image.bounds.width;
  const point = center(increment);
  // A screen point inside the window that is outside the image as a pixel: a window corner,
  // whichever lies beyond the image's size (the window's screen origin varies with the layout).
  const { x: bx, y: by, width: bw, height: bh } = image.bounds;
  const outside = [
    { x: bx + bw - 2, y: by + bh - 2 },
    { x: bx + 2, y: by + bh - 2 },
    { x: bx + bw - 2, y: by + 2 },
    { x: bx + 2, y: by + 2 },
  ].find(
    (p) =>
      p.x < 0 || p.y < 0 || p.x > image.pixelWidth || p.y > image.pixelHeight,
  ) ?? { x: image.pixelWidth + 50, y: 10 };
  const refused = await call("macos_click", {
    observationId: image.captureId,
    x: outside.x,
    y: outside.y,
  });
  assert.equal(
    refused.error?.code,
    "outside_app_window",
    JSON.stringify(refused.error ?? refused.data),
  );
  assert.match(refused.error?.message ?? "", /pixels per point/);
  if (
    outside.x >= bx &&
    outside.x <= bx + bw &&
    outside.y >= by &&
    outside.y <= by + bh
  ) {
    const pixel = `pixel (${Math.round(((outside.x - bx) * image.pixelWidth) / bw)}, ${Math.round(((outside.y - by) * image.pixelHeight) / bh)})`;
    assert.ok(
      (refused.error?.message ?? "").includes(pixel),
      `${pixel} not in ${refused.error?.message}`,
    );
  }
  ok(
    await call("macos_click", {
      observationId: image.captureId,
      x: Math.round((point.x - image.bounds.x) * scale),
      y: Math.round((point.y - image.bounds.y) * scale),
    }),
    "the refused capture still authorizes a click",
  );
  await eventually(
    readState,
    (value) => value.count === start.count + 2,
    "two increments",
  );
  return {
    replaced: replaced.error?.message,
    refused: refused.error?.message,
  };
}
