import assert from "node:assert/strict";
export async function scenario17(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus canvas");
  const o = await observe();
  const data = await ok("macos_press_key", {
    observationId: o.observationId,
    key: "k",
    target: "focused",
  });
  assert.equal(
    (data.focusedTarget as Record<string, unknown>).role,
    "AXLayoutArea",
  );
  await until(state, (s) => s.canvasKeys === "k", "canvas key");
  return data.focusedTarget;
}
