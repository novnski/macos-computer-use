import assert from "node:assert/strict";
export async function scenario23(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  call: typeof import("./native-actions.js").call;
  find: typeof import("./native-actions.js").find;
  refused: typeof import("./native-actions.js").refused;
  center: typeof import("./native-actions.js").center;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { observe, call, find, refused, center, fixtureTime, eventsSince } =
    suiteContext;

  const o = await observe();
  const before = await fixtureTime();
  const one = await call("macos_drag", {
    observationId: o.observationId,
    points: [{ x: 1, y: 1 }],
  });
  assert.equal(one.ok, false);
  const many = await call("macos_drag", {
    observationId: o.observationId,
    points: Array.from({ length: 21 }, (_, i) => ({ x: i, y: i })),
  });
  assert.equal(many.ok, false);
  const pad = find(o, "Drag pad");
  const outside = await refused(
    "macos_drag",
    {
      observationId: o.observationId,
      points: [center(pad), { x: -5000, y: -5000 }],
    },
    "outside_app_window",
  );
  assert.equal(outside?.details?.index, 1);
  await Bun.sleep(200);
  assert.equal(
    (await eventsSince(before, ["drag_down", "drag_move", "drag_up"])).length,
    0,
  );
  return {
    one: one.error?.code ?? "schema",
    many: many.error?.code ?? "schema",
    outside,
  };
}
