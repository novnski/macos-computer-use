import assert from "node:assert/strict";
export async function scenario26(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  ok: typeof import("./native-actions.js").ok;
  eventsSince: typeof import("./native-actions.js").eventsSince;
  state: typeof import("./native-actions.js").state;
  hoverTable: typeof import("./native-actions.js").hoverTable;
}) {
  const { observe, fixtureTime, ok, eventsSince, state, hoverTable } =
    suiteContext;

  const o = await observe();
  const target = o.elements.find(
    (item) =>
      item.title === "Web hover" ||
      item.value === "Web hover" ||
      item.description === "Web hover",
  );
  assert.ok(target, "web hover element");
  const t = await fixtureTime();
  await ok("macos_move", {
    observationId: o.observationId,
    elementId: target.elementId,
    durationMs: 500,
    pointerRoute: "pid",
  });
  await Bun.sleep(300);
  const delivered = (await eventsSince(t, ["window_event"])).map(
    (event) => event.type,
  );
  const events = await eventsSince(t, [
    "web_mouseover",
    "web_mouseenter",
    "web_mousemove",
  ]);
  const s = await state();
  const row = {
    target: "Web hover",
    events: events.map((event) => event.kind),
    hovered: s.web.hovered,
    windowEvents: delivered,
  };
  hoverTable.push(row);
  return row;
}
