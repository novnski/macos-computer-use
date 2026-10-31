import assert from "node:assert/strict";
export async function scenario19(suiteContext: {
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  observe: typeof import("./ax-actions.js").observe;
}) {
  const { clickFieldByCapture, refused, app, observe } = suiteContext;

  await clickFieldByCapture({}, 450);
  const error = await refused(
    "macos_menu",
    { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
    "observation_required",
  );
  assert.match(String(error?.message), /screenshot's captureId/);
  assert.doesNotMatch(String(error?.message), /failed after sending/);
  await observe();
  return error;
}
