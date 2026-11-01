import assert from "node:assert/strict";
export async function scenario16(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  refused: typeof import("./native-actions.js").refused;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, refused, state } = suiteContext;

  await fixtureCommand("focus secure");
  const o = await observe();
  const error = await refused(
    "macos_type_text",
    {
      observationId: o.observationId,
      text: "x",
      mode: "replace",
      overwrite: true,
    },
    "secure_field",
  );
  assert.equal(JSON.stringify(error).includes("hunter2"), false);
  assert.equal(
    error?.details?.difference,
    undefined,
    "secure fields expose no difference",
  );
  assert.equal(
    error?.details?.previousText,
    undefined,
    "secure fields expose no prior preview",
  );
  assert.equal((await state()).secureUnchanged, true);
  return error;
}
