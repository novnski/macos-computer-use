import assert from "node:assert/strict";
export async function scenario8(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("tab-to prefilled");
  await fixtureCommand("focus field");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "ab\tcd",
  });
  // Tab selects the next field's text, so "cd" replaces it.
  const s = await until(
    state,
    (value) => value.prefilled === "cd",
    "typed into the next field",
  );
  assert.equal(s.field, "ab");
  return { data, field: s.field, prefilled: s.prefilled };
}
