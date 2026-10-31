import assert from "node:assert/strict";
export async function scenario8(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
  eventually: typeof import("./batch.js").eventually;
  events: typeof import("./batch.js").events;
  center: typeof import("./batch.js").center;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    call,
    ok,
    eventually,
    events,
    center,
  } = suiteContext;

  await reset();
  const start = await readState();
  const startedAt = Date.now();
  const observation = await observe();
  const increment = element(observation, "AXButton", "Increment");
  const first = await call("macos_click", {
    observationId: observation.observationId,
    elementId: increment.elementId,
  });
  ok(first, "click with an observation");
  const next = String(first.data.observationId ?? "");
  assert.equal(next.length, 36, JSON.stringify(first.data));
  assert.notEqual(next, observation.observationId);
  assert.equal(first.data.requiresObservation, undefined);
  assert.equal(first.data.elements, undefined, "nothing new appeared");
  const reused = await call("macos_click", {
    observationId: observation.observationId,
    elementId: increment.elementId,
  });
  assert.equal(reused.error?.code, "stale_observation");
  // The refusal names the action that used it and the ID it returned; the ID leads the
  // result (section 11aa).
  assert.match(
    reused.error?.message ?? "",
    new RegExp(
      `used by an earlier click.*observationId it returned \\(${next}\\) is the current observation`,
    ),
  );
  assert.ok(
    Object.keys(first.data).indexOf("observationId") <= 1,
    Object.keys(first.data).join(),
  );
  // The returned ID authorizes the next action on an element seen before.
  const second = await call("macos_click", {
    observationId: next,
    elementId: increment.elementId,
  });
  ok(second, "click with the returned observation");
  await eventually(
    readState,
    (value) => value.count === start.count + 2,
    "two increments",
  );
  // New UI: the panel's control comes back with an ID the next action can use.
  const opened = await call("macos_click", {
    observationId: String(second.data.observationId),
    elementId: element(observation, "AXButton", "Open now").elementId,
  });
  ok(opened, "open the panel");
  const lines = (opened.data.elements ?? []) as string[];
  const closeLine = lines.find((line) =>
    line.includes('AXButton "Close panel"'),
  );
  assert.ok(closeLine, JSON.stringify(opened.data));
  const closed = await call("macos_click", {
    observationId: String(opened.data.observationId),
    elementId: closeLine.match(/\[([^\]]+)\]/)?.[1],
  });
  ok(closed, "close the panel by its returned element ID");
  await eventually(
    readState,
    (value) =>
      !value.panelOpen && events(value, "panel_closed", startedAt).length === 1,
    "panel closed",
  );
  // An element carried over from the observation that moved since is refused.
  const shifted = await call("macos_click", {
    observationId: String(closed.data.observationId),
    elementId: element(observation, "AXButton", "Shift target").elementId,
  });
  ok(shifted, "shift the target");
  const moved = await call("macos_click", {
    observationId: String(shifted.data.observationId),
    elementId: element(observation, "AXButton", "Target").elementId,
  });
  assert.equal(
    moved.error?.code,
    "element_changed",
    JSON.stringify(moved.error),
  );
  assert.equal(moved.data.observationId, undefined, "no ID after a refusal");
  // A window that resized drops out: coordinates planned before are refused.
  await reset();
  const fresh = await observe();
  const grown = await call("macos_click", {
    observationId: fresh.observationId,
    elementId: element(fresh, "AXButton", "Grow window").elementId,
  });
  ok(grown, "grow the window");
  const countBefore = (await readState()).count;
  const point = await call("macos_click", {
    observationId: String(grown.data.observationId),
    ...center(element(fresh, "AXButton", "Increment")),
  });
  assert.equal(
    point.error?.code,
    "outside_app_window",
    JSON.stringify(point.error),
  );
  assert.match(String(point.error?.message), /moved, resized or opened/);
  await Bun.sleep(300);
  const after = await readState();
  assert.equal(after.count, countBefore, "the coordinate click never ran");
  assert.equal(
    events(after, "target_pressed", startedAt).length,
    0,
    "the moved target was never pressed",
  );
  return {
    first: first.data,
    panelElements: lines,
    moved: moved.error,
    point: point.error,
  };
}
