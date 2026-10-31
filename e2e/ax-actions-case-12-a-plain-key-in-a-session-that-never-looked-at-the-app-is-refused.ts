import assert from "node:assert/strict";
export async function scenario12(suiteContext: {
  connectSession: typeof import("./ax-actions.js").connectSession;
  state: typeof import("./ax-actions.js").state;
  callOn: typeof import("./ax-actions.js").callOn;
  app: typeof import("./ax-actions.js").app;
}) {
  const { connectSession, state, callOn, app } = suiteContext;

  const fresh = await connectSession("ax-actions-fresh");
  try {
    const before = await state();
    const reply = await callOn(fresh, "macos_press_key", {
      app: app(),
      key: "return",
    });
    assert.equal(
      reply.error?.code,
      "observation_required",
      JSON.stringify(reply),
    );
    assert.match(String(reply.error?.message), /has not looked at/);
    await Bun.sleep(300);
    const after = await state();
    assert.equal(after.field, before.field);
    assert.equal(after.invocations.length, before.invocations.length);
    return reply.error;
  } finally {
    await fresh.close();
  }
}
