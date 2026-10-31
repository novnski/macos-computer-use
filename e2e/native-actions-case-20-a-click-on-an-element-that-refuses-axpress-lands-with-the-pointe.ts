import assert from "node:assert/strict";
export async function scenario20(suiteContext: {
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { fixtureTime, observe, find, ok, until, eventsSince } = suiteContext;

  const t = await fixtureTime();
  const o = await observe();
  const button = find(o, "Refusing press", "AXButton");
  const data = await ok("macos_click", {
    observationId: o.observationId,
    elementId: button.elementId,
  });
  assert.equal(
    (data.pressFallback as { axError?: number } | undefined)?.axError,
    -25200,
    JSON.stringify(data).slice(0, 400),
  );
  const clicks = await until(
    () => eventsSince(t, ["refusing_click"]),
    (events) => events.length > 0,
    "pointer click on the refusing button",
  );
  return { fallback: data.pressFallback, clicks: clicks.length };
}
