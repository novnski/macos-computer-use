import assert from "node:assert/strict";
export async function scenario24(suiteContext: {
  call: typeof import("./native-actions.js").call;
  app: typeof import("./native-actions.js").app;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
}) {
  const { call, app, observe, refused } = suiteContext;

  const shot = await call("macos_screenshot", {
    app: app(),
    image: { maxLongEdge: 400 },
  });
  assert.equal(shot.ok, true, JSON.stringify(shot.error));
  const o = await observe();
  // (5, 5) is in the menu bar as a screen point, inside the window as a pixel.
  const error = await refused(
    "macos_click",
    { observationId: o.observationId, x: 5, y: 5 },
    "outside_app_window",
  );
  assert.match(
    String(error?.message),
    /pixels of the last screenshot of this app \(\d+x\d+\), they are the screen point \(\d+, \d+\)/,
  );
  return error?.message;
}
