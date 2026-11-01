import assert from "node:assert/strict";
export async function scenario22(suiteContext: {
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
    key: "cmd+k cmd+j",
  });
  assert.equal(data.dispatched, true);
  const route = data.keyRoute as { route?: string; menuPath?: string[] };
  assert.equal(route.route, "menu");
  assert.deepEqual(route.menuPath, ["Actions", "Chord Command [⌘K ⌘J]"]);
  const ran = await ranAfter(count, "chord");
  assert.deepEqual(
    ran.map((item) => item.name),
    ["chord"],
  );
  return { route, ran };
}
