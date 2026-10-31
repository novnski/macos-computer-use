import assert from "node:assert/strict";
export async function scenario11(suiteContext: {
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
  const data = await ok("macos_press_key", { app: app(), key: "cmd+j" });
  await ranAfter(count, "delegate");
  assert.equal(data.implicitObservation, true);
  assert.deepEqual((data.shortcut as { pressedAs?: string[] }).pressedAs, [
    "Actions",
    "Delegate Command",
  ]);
  return data;
}
