import assert from "node:assert/strict";
export async function scenario27(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  refused: typeof import("./native-actions.js").refused;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { observe, find, fixtureTime, refused, eventsSince } = suiteContext;

  const o = await observe();
  const target = find(o, "Tool tip button");
  const t = await fixtureTime();
  const error = await refused(
    "macos_move",
    { observationId: o.observationId, elementId: target.elementId },
    "hover_requires_foreground",
  );
  assert.equal(error?.details?.help, "Fixture tool tip text");
  await Bun.sleep(400);
  assert.equal(
    (await eventsSince(t, ["window_event"])).length,
    0,
    "nothing sent",
  );
  return error;
}
