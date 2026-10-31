import assert from "node:assert/strict";
export async function scenario9(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("tab-to secure");
  await fixtureCommand("focus field");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    { observationId: o.observationId, text: "ab\tsecret" },
    "secure_field",
  );
  const s = await until(
    state,
    (value) => value.field === "ab",
    "the text before the Tab",
  );
  assert.equal(s.secureUnchanged, true);
  await fixtureCommand("tab-to none");
  return { error, field: s.field };
}
