import assert from "node:assert/strict";
import { proveExplicitX } from "./ax-actions-key-proof.js";
export async function scenario12(suiteContext: {
  connectSession: typeof import("./ax-actions.js").connectSession;
  state: typeof import("./ax-actions.js").state;
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  callOn: typeof import("./ax-actions.js").callOn;
  app: typeof import("./ax-actions.js").app;
}) {
  const { connectSession, state, fixtureCommand, callOn, app } = suiteContext;
  await fixtureCommand("field ");
  const fresh = await connectSession("ax-actions-fresh");
  try {
    const before = await state();
    const reply = await callOn(fresh, "macos_press_key", {
      app: app(),
      key: "x",
    });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(
      reply.error?.code,
      "menu_shortcut_not_found",
      JSON.stringify(reply),
    );
    await Bun.sleep(300);
    const after = await state();
    assert.equal(
      after.field,
      before.field,
      "unobserved plain key sent no input",
    );
    assert.equal(after.invocations.length, before.invocations.length);
    const explicit = await proveExplicitX(
      (name, args) => callOn(fresh, name, args),
      app(),
      state,
    );
    return { refusal: reply.error, explicit };
  } finally {
    await fresh.close();
  }
}
