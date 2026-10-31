import assert from "node:assert/strict";
import type { FixtureEvent } from "./native-actions.js";
export async function scenario22(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { observe, find, fixtureTime, ok, until, eventsSince } = suiteContext;

  const o = await observe();
  const pad = find(o, "Drag pad");
  assert.ok(pad.bounds);
  const { x, y, width, height } = pad.bounds;
  const points = [
    { x: x + 20, y: y + 20 },
    { x: x + width - 20, y: y + 20 },
    { x: x + width - 20, y: y + height - 20 },
    { x: x + 20, y: y + height - 20 },
    { x: x + width / 2, y: y + height / 2 },
  ];
  const t = await fixtureTime();
  const data = await ok("macos_drag", {
    observationId: o.observationId,
    points,
  });
  const events = await until(
    () => eventsSince(t, ["drag_down", "drag_move", "drag_up", "window_event"]),
    (e) => e.some((event) => event.kind === "drag_up"),
    "drag up",
  );
  const at = (event: FixtureEvent) => ({
    x: Number(event.x),
    y: Number(event.y),
  });
  const near = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y) < 2;
  const down = events.find((event) => event.kind === "drag_down");
  const up = events.find((event) => event.kind === "drag_up");
  assert.ok(down && up);
  assert.ok(near(at(down), points[0]), JSON.stringify(down));
  assert.ok(near(at(up), points[4]), JSON.stringify(up));
  // The path turns at each corner. The worker posts ten samples per segment and AppKit may
  // coalesce one of them, the corner itself included (a foreground VM run missed {340, 430}),
  // so a sample within one step of the corner counts; a path that cut the corner passes far
  // more than a step away.
  const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);
  for (const [index, point] of points.slice(1, 4).entries()) {
    const step =
      Math.max(
        distance(points[index], point),
        distance(point, points[index + 2]),
      ) / 10;
    assert.ok(
      events.some(
        (event) =>
          event.kind === "drag_move" && distance(at(event), point) <= step + 1,
      ),
      `path missed ${JSON.stringify(point)}`,
    );
  }
  assert.equal(
    events.some((event) => event.active),
    false,
  );
  return { drag: data.drag, events: events.length };
}
