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
  assert.deepEqual((data.shortcut as { pressedAs?: string[] }).pressedAs, [
    "Actions",
    "Chord Command [⌘K ⌘J]",
  ]);
  await ranAfter(count, "chord");
  return data.shortcut;
}
