import assert from "node:assert/strict";
export async function scenario14(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  state: typeof import("./ax-actions.js").state;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
}) {
  const { observe, state, fixtureCommand, refused, app } = suiteContext;

  const o = await observe();
  const before = await state();
  await fixtureCommand("movewindow 40");
  try {
    const error = await refused(
      "macos_press_key",
      { app: app(), key: "x" },
      "observation_required",
    );
    assert.match(
      String(error?.message),
      /focused window is not one your last look showed/,
    );
    assert.match(String(error?.message), new RegExp(String(o.observationId)));
    await Bun.sleep(300);
    assert.equal((await state()).field, before.field);
    return error;
  } finally {
    await fixtureCommand("movewindow -40");
    await observe();
  }
}
