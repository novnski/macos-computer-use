import assert from "node:assert/strict";
export async function scenario15(suiteContext: {
  fixtureCommand: typeof import("./ax-actions.js").fixtureCommand;
  clickFieldByCapture: (
    extra?: Record<string, unknown>,
    right?: number,
  ) => Promise<Record<string, unknown>>;
  ok: typeof import("./ax-actions.js").ok;
  app: typeof import("./ax-actions.js").app;
  until: typeof import("./ax-actions.js").until;
  state: typeof import("./ax-actions.js").state;
}) {
  const { fixtureCommand, clickFieldByCapture, ok, app, until, state } =
    suiteContext;

  await fixtureCommand("field ");
  const click = await clickFieldByCapture();
  assert.equal(
    (click.effect as { kind?: string } | undefined)?.kind,
    "changed",
  );
  const data = await ok("macos_press_key", { app: app(), key: "x" });
  assert.equal(data.implicitObservation, true, JSON.stringify(data));
  const after = await until(state, (value) => value.field === "x", "x typed");
  return {
    implicitObservation: data.implicitObservation,
    field: after.field,
  };
}
