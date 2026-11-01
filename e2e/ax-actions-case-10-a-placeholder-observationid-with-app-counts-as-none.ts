import assert from "node:assert/strict";
export async function scenario10(suiteContext: {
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

  const count = (await state()).invocations.length;
  const error = await refused(
    "macos_menu",
    {
      action: "invoke",
      app: app(),
      observationId: "x",
      path: ["Actions", "Delegate Command"],
    },
    "stale_observation",
  );
  await Bun.sleep(300);
  assert.equal(
    (await state()).invocations.length,
    count,
    "stale ID sent no command",
  );
  const data = await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  const ran = await ranAfter(count, "delegate");
  assert.deepEqual(
    ran.map((item) => item.name),
    ["delegate"],
  );
  assert.equal(data.dispatched, true);
  return { error, data, ran };
}
