import assert from "node:assert/strict";
import { proveExplicitX } from "./ax-actions-key-proof.js";
export async function scenario13(suiteContext: {
  connectSession: typeof import("./ax-actions.js").connectSession;
  callOn: typeof import("./ax-actions.js").callOn;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  state: typeof import("./ax-actions.js").state;
  app: typeof import("./ax-actions.js").app;
}) {
  const { connectSession, callOn, fixtureCommand, state, app } = suiteContext;
  await fixtureCommand("field ");
  const fresh = await connectSession("ax-actions-implicit");
  try {
    const before = await state();
    const menu = await callOn(fresh, "macos_menu", {
      action: "invoke",
      app: app(),
      path: ["Actions", "Disabled Command"],
    });
    assert.equal(menu.ok, false, JSON.stringify(menu));
    assert.equal(menu.error?.code, "menu_item_disabled", JSON.stringify(menu));
    const key = await callOn(fresh, "macos_press_key", {
      app: app(),
      key: "x",
    });
    assert.equal(key.ok, false, JSON.stringify(key));
    assert.equal(
      key.error?.code,
      "menu_shortcut_not_found",
      JSON.stringify(key),
    );
    await Bun.sleep(300);
    const after = await state();
    assert.equal(after.field, before.field);
    assert.equal(after.invocations.length, before.invocations.length);
    const explicit = await proveExplicitX(
      (name, args) => callOn(fresh, name, args),
      app(),
      state,
    );
    return { menu: menu.error, key: key.error, explicit };
  } finally {
    await fresh.close();
  }
}
