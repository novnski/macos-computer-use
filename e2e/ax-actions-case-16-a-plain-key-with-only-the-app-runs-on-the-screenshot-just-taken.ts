import assert from "node:assert/strict";
import { captureMetadata } from "./ax-actions-capture-metadata.js";
import { proveExplicitX } from "./ax-actions-key-proof.js";
export async function scenario16(suiteContext: {
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  observe: typeof import("./ax-actions.js").observe;
  call: typeof import("./ax-actions.js").call;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  state: typeof import("./ax-actions.js").state;
}) {
  const { fixtureCommand, observe, call, refused, app, state } = suiteContext;
  await fixtureCommand("field ");
  const o = await observe();
  const windowId = (o as unknown as { windows: { windowId: number }[] })
    .windows[0].windowId;
  const shot = captureMetadata(
    await call("macos_screenshot", { app: app(), windowId }),
  );
  const before = await state();
  const refusal = await refused(
    "macos_press_key",
    { app: app(), key: "x" },
    "menu_shortcut_not_found",
  );
  await Bun.sleep(300);
  assert.equal(
    (await state()).field,
    before.field,
    "screenshot alone did not authorize an app-only plain key",
  );
  const explicit = await proveExplicitX(call, app(), state);
  return { captureId: shot.captureId, refusal, explicit };
}
