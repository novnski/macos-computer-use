import assert from "node:assert/strict";
export async function scenario10(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("tab-to checkbox");
  await fixtureCommand("focus field");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    { observationId: o.observationId, text: "ab\t x" },
    "focus_unconfirmed",
  );
  await Bun.sleep(300);
  const s = await state();
  assert.equal(s.checkbox, false, JSON.stringify(s));
  await fixtureCommand("tab-to none");
  return { error, field: s.field };
}
