import assert from "node:assert/strict";
export async function scenario23(suiteContext: {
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
  const data = await ok("macos_press_key", {
    app: app(),
    key: "cmd+j",
    delivery: "foreground",
  });
  const ran = await ranAfter(count, "delegate");
  const entry = ran.find((item) => item.name === "delegate");
  assert.equal(entry?.active, false, JSON.stringify(entry));
  assert.equal(data.deliveryUpgrade, undefined, JSON.stringify(data));
  return { data, entry };
}
