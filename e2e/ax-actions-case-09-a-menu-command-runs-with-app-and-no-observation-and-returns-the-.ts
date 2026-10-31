import assert from "node:assert/strict";
export async function scenario9(suiteContext: {
  state: typeof import("./ax-actions.js").state;
  ok: typeof import("./ax-actions.js").ok;
  app: typeof import("./ax-actions.js").app;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { state, ok, app, ranAfter } = suiteContext;

  const count = (await state()).invocations.length;
  const data = await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  assert.equal(data.implicitObservation, true, JSON.stringify(data));
  assert.equal(String(data.observationId).length, 36);
  return data;
}
