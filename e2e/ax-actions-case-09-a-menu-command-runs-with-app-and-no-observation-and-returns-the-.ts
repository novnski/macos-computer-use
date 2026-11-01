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
  assert.equal(data.dispatched, true, JSON.stringify(data));
  assert.equal(data.requiresObservation, false, JSON.stringify(data));
  assert.match(String(data.observationId), /^[0-9a-f-]{36}$/);
  const route = data.keyRoute as { route?: string; menuPath?: string[] };
  assert.equal(route.route, "menu");
  assert.deepEqual(route.menuPath, ["Actions", "Delegate Command"]);
  return data;
}
