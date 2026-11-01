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
    const armed = (await state()) as Awaited<ReturnType<typeof state>> & {
      swapArmed: boolean;
      swapTriggered: boolean;
      swapTitle: string;
    };
    assert.equal(armed.swapArmed, true, "fixture armed before the shortcut");
    assert.equal(armed.swapTriggered, false);
    assert.equal(armed.swapTitle, "Swap Command");
    const count = armed.invocations.length;
    const error = await refused(
      "macos_press_key",
      { app: app(), key: "cmd+shift+e" },
      "menu_changed",
    );
    await Bun.sleep(300);
    const changed = (await state()) as typeof armed;
    const ran = await invocationsSince(count);
    assert.equal(
      changed.swapTriggered,
      true,
      "fixture swapped during shortcut read",
    );
    assert.equal(changed.swapTitle, "Swapped Command");
    assert.equal(changed.swapArmed, false);
    assert.equal(ran.length, 0, JSON.stringify(ran));
    return { error, armed, changed, ran };
  } finally {
    await fixtureCommand("swap restore");
  }
}
