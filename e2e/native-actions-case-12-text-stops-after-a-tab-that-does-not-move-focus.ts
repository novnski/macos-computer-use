import assert from "node:assert/strict";
export async function scenario12(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("tab-to none");
  await fixtureCommand("focus field");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    { observationId: o.observationId, text: "ab\tcd" },
    "focus_not_moved",
  );
  await Bun.sleep(300);
  const s = await state();
  assert.ok(
    !s.field.includes("cd") && !s.prefilled.includes("cd"),
    JSON.stringify(s.field),
  );
  return { error, field: s.field };
}
