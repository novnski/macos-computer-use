import assert from "node:assert/strict";
export async function scenario5(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("focus prefilled");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    { observationId: o.observationId, text: "New", mode: "replace" },
    "would_replace_content",
  );
  assert.equal(error?.details?.previousText, "Keep this text");
  await Bun.sleep(300);
  assert.equal((await state()).prefilled, "Keep this text");
  return error?.details;
}
