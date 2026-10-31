import assert from "node:assert/strict";
export async function scenario25(suiteContext: {
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  state: typeof import("./ax-actions.js").state;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  invocationsSince: typeof import("./ax-actions.js").invocationsSince;
}) {
  const { fixtureCommand, state, refused, app, invocationsSince } =
    suiteContext;

  await fixtureCommand("swap arm");
  try {
    const count = (await state()).invocations.length;
    const error = await refused(
      "macos_press_key",
      { app: app(), key: "cmd+shift+e" },
      "menu_changed",
    );
    await Bun.sleep(300);
    const ran = await invocationsSince(count);
    assert.equal(ran.length, 0, JSON.stringify(ran));
    return error;
  } finally {
    await fixtureCommand("swap restore");
  }
}
