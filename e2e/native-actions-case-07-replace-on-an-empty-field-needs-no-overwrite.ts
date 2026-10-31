import assert from "node:assert/strict";
export async function scenario7(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus field");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "fresh",
    mode: "replace",
  });
  assert.equal((data.replaced as Record<string, unknown>).previousText, "");
  await until(state, (s) => s.field === "fresh", "typed");
  return data;
}
