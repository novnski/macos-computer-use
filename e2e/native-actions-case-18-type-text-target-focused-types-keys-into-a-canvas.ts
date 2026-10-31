export async function scenario18(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
}) {
  const { fixtureCommand, observe, ok, until, state } = suiteContext;

  await fixtureCommand("focus canvas");
  const o = await observe();
  const data = await ok("macos_type_text", {
    observationId: o.observationId,
    text: "hi",
    target: "focused",
  });
  await until(state, (s) => s.canvasKeys === "khi", "canvas typing");
  return data;
}
