import assert from "node:assert/strict";
export async function scenario13(suiteContext: {
  connectSession: typeof import("./ax-actions.js").connectSession;
  callOn: typeof import("./ax-actions.js").callOn;
  app: typeof import("./ax-actions.js").app;
}) {
  const { connectSession, callOn, app } = suiteContext;

  const fresh = await connectSession("ax-actions-implicit");
  try {
    const menu = await callOn(fresh, "macos_menu", {
      action: "invoke",
      app: app(),
      path: ["Actions", "Disabled Command"],
    });
    assert.equal(menu.error?.code, "menu_item_disabled", JSON.stringify(menu));
    const key = await callOn(fresh, "macos_press_key", {
      app: app(),
      key: "return",
    });
    assert.equal(key.error?.code, "observation_required", JSON.stringify(key));
    assert.match(String(key.error?.message), /has not looked at/);
    return key.error;
  } finally {
    await fresh.close();
  }
}
