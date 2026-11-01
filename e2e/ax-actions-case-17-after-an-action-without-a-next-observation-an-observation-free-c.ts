import assert from "node:assert/strict";
export async function scenario17(suiteContext: {
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  state: typeof import("./ax-actions.js").state;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  observe: typeof import("./ax-actions.js").observe;
  ok: typeof import("./ax-actions.js").ok;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { clickFieldByCapture, state, refused, app, observe, ok, ranAfter } =
    suiteContext;

  // A click on the blank area shows no confirmed change, so its outcome is not known.
  const click = await clickFieldByCapture({}, 450);
  assert.equal(click.dispatched, true);
  assert.equal(click.requiresObservation, true);
  assert.equal((click.effect as { kind?: string }).kind, "unknown");
  const count = (await state()).invocations.length;
  const error = await refused(
    "macos_menu",
    { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
    "observation_required",
  );
  await Bun.sleep(300);
  assert.equal((await state()).invocations.length, count);
  await observe();
  await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  return error;
}
