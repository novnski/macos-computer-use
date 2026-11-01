import assert from "node:assert/strict";
import { proveExplicitX } from "./ax-actions-key-proof.js";
export async function scenario14(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  state: typeof import("./ax-actions.js").state;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  refused: typeof import("./ax-actions.js").refused;
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
}) {
  const { observe, state, fixtureCommand, refused, call, app } = suiteContext;
  await fixtureCommand("field ");
  const earlier = await observe();
  const before = await state();
  await fixtureCommand("movewindow 40");
  try {
    const error = await refused(
      "macos_press_key",
      { app: app(), key: "x" },
      "menu_shortcut_not_found",
    );
    await Bun.sleep(300);
    assert.equal(
      (await state()).field,
      before.field,
      "app-only plain key sent nothing",
    );
    const explicit = await proveExplicitX(call, app(), state);
    return { earlierObservation: earlier.observationId, error, explicit };
  } finally {
    await fixtureCommand("movewindow -40");
    await observe();
  }
}
