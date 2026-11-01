import assert from "node:assert/strict";
export async function scenario19(suiteContext: {
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  refused: typeof import("./ax-actions.js").refused;
  app: typeof import("./ax-actions.js").app;
  observe: typeof import("./ax-actions.js").observe;
  state: typeof import("./ax-actions.js").state;
}) {
  const { clickFieldByCapture, refused, app, observe, state } = suiteContext;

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
  assert.match(String(error?.message), /observe.*before another command/i);
  assert.match(String(error?.message), /nothing was sent/i);
  assert.doesNotMatch(String(error?.message), /failed after sending/);
  assert.equal((await state()).invocations.length, count);
  await observe();
  return error;
}
