export async function scenario19(suiteContext: {
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { fixtureTime, fixtureCommand, observe, ok, until, eventsSince } =
    suiteContext;

  const t = await fixtureTime();
  await fixtureCommand("focus canvas");
  const o = await observe();
  const data = await ok("macos_click", {
    observationId: o.observationId,
    target: "focused",
  });
  const presses = await until(
    () => eventsSince(t, ["canvas_press", "canvas_click"]),
    (e) => e.length > 0,
    "canvas press",
  );
  return { focusedTarget: data.focusedTarget, presses };
}
