import assert from "node:assert/strict";
export async function scenario23(suiteContext: {
  state: typeof import("./ax-actions.js").state;
  ok: typeof import("./ax-actions.js").ok;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { state, ok, refused, app, ranAfter } = suiteContext;

  const before = await state();
  const noShortcut = await refused(
    "macos_press_key",
    { app: app(), key: "x", delivery: "foreground" },
    "menu_shortcut_not_found",
  );
  const explicitLease = await refused(
    "macos_press_key",
    { app: app(), key: "cmd+j", foreground: "lease" },
    "invalid_input",
  );
  await Bun.sleep(300);
  assert.equal((await state()).field, before.field, "no focused-key fallback");
  assert.equal(
    (await state()).invocations.length,
    before.invocations.length,
    "refusals sent no menu command",
  );
  const count = before.invocations.length;
  const data = await ok("macos_press_key", {
    app: app(),
    key: "cmd+j",
    delivery: "foreground",
  });
  const ran = await ranAfter(count, "delegate");
  const entry = ran.find((item) => item.name === "delegate");
  assert.equal(entry?.active, false, JSON.stringify(entry));
  assert.equal(data.deliveryUpgrade, undefined, JSON.stringify(data));
  assert.equal(data.dispatched, true);
  assert.deepEqual((data.keyRoute as { menuPath?: string[] }).menuPath, [
    "Actions",
    "Delegate Command",
  ]);
  assert.deepEqual(
    ran.map((item) => item.name),
    ["delegate"],
  );
  return { data, entry, noShortcut, explicitLease };
}
