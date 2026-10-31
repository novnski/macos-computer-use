export async function scenario15(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
}) {
  const { fixtureCommand, until, state, observe, call } = suiteContext;

  await fixtureCommand("clear");
  await fixtureCommand("fill web-ta 12");
  await fixtureCommand("focus web-ta");
  // Page script runs after the command: wait for the page itself.
  await until(
    state,
    (s) => s.web?.ta?.length === 12 && s.web?.focused === "ta",
    "web textarea filled and focused",
  );
  const o = await observe();
  const reply = await call("macos_type_text", {
    observationId: o.observationId,
    text: "web new",
    mode: "replace",
    overwrite: true,
  });
  await Bun.sleep(500);
  const s = await state();
  return { reply: reply.ok ? reply.data : reply.error, value: s.web.ta };
}
