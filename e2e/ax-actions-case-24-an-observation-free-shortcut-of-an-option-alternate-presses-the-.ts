import assert from "node:assert/strict";
export async function scenario24(suiteContext: {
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
    key: "cmd+alt+t",
  });
  const ran = await ranAfter(count, "twinAlternate");
  assert.equal(
    ran.some((entry) => entry.name === "twin"),
    false,
    JSON.stringify(ran),
  );
  return { shortcut: data.shortcut, ran: ran.map((entry) => entry.name) };
}
