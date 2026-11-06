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
  command: typeof import("./batch.js").command;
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
    command,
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
  // A Rust successor is a complete read: `requiresObservation: false` and every current row, each
  // with an ID the next action can use (docs/features/rust-action-successors.md). Swift returned
  // neither the flag nor rows when nothing new appeared.
  assert.equal(first.data.requiresObservation, false);
  assert.equal(first.data.truncated, false, JSON.stringify(first.data));
  assert.ok(
    (first.data.elements as string[]).some((line) =>
      line.includes(`[${increment.elementId}] AXButton "Increment"`),
    ),
    "the successor lists the pressed control under its ID",
  );
  const reused = await call("macos_click", {
    observationId: observation.observationId,
    elementId: increment.elementId,
  });
  assert.equal(reused.error?.code, "stale_observation");
  // The refusal names the returned ID; the Rust store does not track the action that spent it, so
  // the retired "used by an earlier click" wording is gone (docs/features/tool-loop.md, 11aa).
  const refusal = reused.error?.message ?? "";
  assert.ok(refusal.includes(next), refusal);
  assert.match(refusal, /do not replay/);
  assert.equal(reused.error?.details?.replay, false);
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
  // A frame that changed after the authorizing read is refused. A Rust successor re-reads every
  // row, so this needs a change the read did not see, not an ID carried across an action.
  const widenAt = Date.now();
  const authorizing = await observe();
  const target = element(authorizing, "AXButton", "Target");
  await command("widen_target");
  await eventually(
    readState,
    (value) => events(value, "target_widened", widenAt).length > 0,
    "target widened",
  );
  const moved = await call("macos_click", {
    observationId: authorizing.observationId,
    elementId: target.elementId,
  });
  assert.equal(
    moved.error?.code,
    "element_changed",
    JSON.stringify(moved.error),
  );
  assert.equal(moved.data.observationId, undefined, "no ID after a refusal");
  // The successor's windows are read after the action, so coordinates are checked against where
  // the windows are now (docs/features/tool-loop.md, section 1b): beyond the grown window, nothing.
  await reset();
  const fresh = await observe();
  const grown = await call("macos_click", {
    observationId: fresh.observationId,
    elementId: element(fresh, "AXButton", "Grow window").elementId,
  });
  ok(grown, "grow the window");
  const countBefore = (await readState()).count;
  const frame = element(fresh, "AXWindow").bounds;
  const point = await call("macos_click", {
    observationId: String(grown.data.observationId),
    x: frame.x + frame.width + 40,
    y: frame.y + 20,
  });
  assert.equal(
    point.error?.code,
    "outside_app_window",
    JSON.stringify(point.error),
  );
  assert.match(String(point.error?.message), /nothing was sent/);
  await Bun.sleep(300);
  const after = await readState();
  assert.equal(after.count, countBefore, "the coordinate click never ran");
  assert.equal(
    events(after, "target_pressed", startedAt).length,
    0,
    "the changed target was never pressed",
  );
  // Last, so the safety checks above still report if this ordering regresses: the ID leads the
  // result so a reader of a shortened result still sees it (docs/features/tool-loop.md, 11aa).
  assert.ok(
    Object.keys(first.data).indexOf("observationId") <= 1,
    Object.keys(first.data).join(),
  );
  return {
    first: first.data,
    panelElements: lines,
    moved: moved.error,
    point: point.error,
  };
}
