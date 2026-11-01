export async function scenario37(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  ok: typeof import("./native-actions.js").ok;
  center: typeof import("./native-actions.js").center;
  refused: typeof import("./native-actions.js").refused;
}) {
  const { observe, find, ok, center, refused } = suiteContext;

  const o = await observe();
  const canvas = find(o, "Canvas");
  const paired = await ok("macos_click", {
    observationId: o.observationId,
    elementId: canvas.elementId,
    includeScreenshot: true,
  });
  const image = paired.screenshot as {
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  };
  const target = center(canvas);
  await ok("macos_click", {
    observationId: image.captureId,
    x: ((target.x - image.bounds.x) * image.pixelWidth) / image.bounds.width,
    y: ((target.y - image.bounds.y) * image.pixelHeight) / image.bounds.height,
  });
  return await refused(
    "macos_click",
    { observationId: paired.observationId, elementId: canvas.elementId },
    "stale_observation",
  );
}
