import assert from "node:assert/strict";
export async function scenario14(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("fill follow 600");
  await fixtureCommand("focus follow");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "short",
    mode: "replace",
    overwrite: true,
  });
  const replaced = data.replaced as Record<string, unknown>;
  assert.equal(String(replaced.previousText).length, 500);
  assert.equal(replaced.previousLength, 600);
  assert.equal(replaced.previousTruncated, true);
  await until(state, (s) => s.follow === "short", "replaced");
  return {
    previousLength: replaced.previousLength,
    truncated: replaced.previousTruncated,
  };
}
