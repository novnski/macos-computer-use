import assert from "node:assert/strict";
export async function scenario31(suiteContext: {
  fixtureCommand: typeof import("./native-actions.js").fixtureCommand;
  until: typeof import("./native-actions.js").until;
  state: typeof import("./native-actions.js").state;
  observe: typeof import("./native-actions.js").observe;
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  shot: (
    identity: string,
    windowId: number,
  ) => Promise<{
    pixel: (point: { x: number; y: number }) => { x: number; y: number };
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  }>;
  app: typeof import("./native-actions.js").app;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  ok: typeof import("./native-actions.js").ok;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const {
    fixtureCommand,
    until,
    state,
    observe,
    center,
    find,
    shot,
    app,
    fixtureTime,
    ok,
    eventsSince,
  } = suiteContext;

  await fixtureCommand("cover on");
  const covered = await until(
    state,
    (value) => Number(value.coverWindowNumber) > 0,
    "cover window",
  );
  const o = await observe();
  const target = center(find(o, "Canvas"));
  const image = await shot(app(), Number(covered.mainWindowNumber));
  const t = await fixtureTime();
  const data = await ok("macos_click", {
    observationId: image.captureId,
    ...image.pixel(target),
  });
  const events = await until(
    () => eventsSince(t, ["canvas_click", "cover_click"]),
    (value) => value.length > 0,
    "press",
  );
  await fixtureCommand("cover off");
  assert.deepEqual(
    events.map((event) => event.kind),
    ["canvas_click"],
    JSON.stringify(events),
  );
  return { data, events };
}
