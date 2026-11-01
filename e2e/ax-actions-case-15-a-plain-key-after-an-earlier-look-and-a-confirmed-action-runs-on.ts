import assert from "node:assert/strict";
import { proveCaptureChange } from "./ax-actions-capture-proof.js";
import { proveExplicitX } from "./ax-actions-key-proof.js";
export async function scenario15(suiteContext: {
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  refused: typeof import("./ax-actions.js").refused;
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  state: typeof import("./ax-actions.js").state;
}) {
  const { fixtureCommand, clickFieldByCapture, refused, call, app, state } =
    suiteContext;
  await fixtureCommand("field ");
  const { click, evidence } = await proveCaptureChange({
    clickFieldByCapture,
    state,
  });
  const before = await state();
  const refusal = await refused(
    "macos_press_key",
    { app: app(), key: "x" },
    "menu_shortcut_not_found",
  );
  await Bun.sleep(300);
  assert.equal((await state()).field, before.field);
  const explicit = await proveExplicitX(call, app(), state);
  return { click: click.effect, evidence, refusal, explicit };
}
