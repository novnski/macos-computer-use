import assert from "node:assert/strict";
import type { Json } from "./batch.js";
export async function scenario7(suiteContext: {
  readState: typeof import("./batch.js").readState;
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
  element: typeof import("./batch.js").element;
  command: typeof import("./batch.js").command;
  eventually: typeof import("./batch.js").eventually;
}) {
  const {
    readState,
    reset,
    observe,
    call,
    app,
    ok,
    element,
    command,
    eventually,
  } = suiteContext;

  const results: Record<string, unknown> = {};
  const since = async (at: number, names: string[]) =>
    (await readState()).events.filter(
      (item) => item.at >= at && names.includes(item.name),
    );
  // target "focused": the field the reset focused, named in every step's result.
  await reset();
  let observation = await observe();
  const focused = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "type_text", text: "Grace", target: "focused" },
      { type: "press_key", key: "left", target: "focused" },
      { type: "click", target: "focused" },
    ],
  });
  ok(focused, "focused steps");
  for (const step of focused.data.steps)
    assert.equal(
      step.result?.focusedTarget?.role,
      "AXTextField",
      JSON.stringify(step),
    );
  // Typing records no fixture event, so the field is read back through an observation.
  assert.equal(element(await observe(), "AXTextField").value, "Grace");
  results.focused = focused.data.steps.map((step: Json) => ({
    status: step.status,
    focusedTarget: step.result.focusedTarget,
  }));

  // Nothing focused: the step is refused before anything is sent; later steps never run.
  await reset();
  let at = Date.now();
  await command("unfocus");
  await eventually(
    async () => since(at, ["unfocused"]),
    (events) => events.length > 0,
    "fixture unfocused",
  );
  observation = await observe();
  let increment = element(observation, "AXButton", "Increment");
  let start = await readState();
  const unfocused = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      { type: "type_text", text: "nowhere", target: "focused" },
      { type: "click", elementId: increment.elementId },
    ],
  });
  assert.equal(unfocused.ok, false);
  assert.equal(unfocused.error?.code, "no_focused_element");
  assert.deepEqual(
    unfocused.data.steps.map((step: Json) => step.status),
    ["dispatched", "failed", "not_executed"],
  );
  await Bun.sleep(400);
  let state = await readState();
  assert.equal(state.count, start.count + 1, "only the first click ran");
  assert.equal(
    element(await observe(), "AXTextField").value ?? "",
    "",
    "nothing was typed",
  );
  results.unfocused = unfocused.data.steps.map((step: Json) => step.status);

  // Hover in the background on an AppKit app: refused like macos_move, nothing sent.
  await reset();
  observation = await observe();
  increment = element(observation, "AXButton", "Increment");
  start = await readState();
  const hover = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [
      { type: "click", elementId: increment.elementId },
      { type: "move", elementId: increment.elementId },
      { type: "click", elementId: increment.elementId },
    ],
  });
  assert.equal(hover.ok, false);
  assert.equal(hover.error?.code, "hover_requires_foreground");
  assert.deepEqual(
    hover.data.steps.map((step: Json) => step.status),
    ["dispatched", "failed", "not_executed"],
  );
  await Bun.sleep(400);
  state = await readState();
  assert.equal(state.count, start.count + 1, "only the first click ran");
  results.hover = hover.data.steps[1].error;

  // A drag path across the canvas: down at the first point, drags through the middle one, up at
  // the last (canvas coordinates are not flipped: y grows upwards).
  await reset();
  observation = await observe();
  const slider = element(observation, "AXSlider");
  const scroll = element(observation, "AXScrollArea");
  const y = (slider.bounds.y + slider.bounds.height + scroll.bounds.y) / 2;
  const path = [
    { x: slider.bounds.x + 40, y: y - 15 },
    { x: slider.bounds.x + 120, y: y + 15 },
    { x: slider.bounds.x + 200, y: y - 10 },
  ];
  at = Date.now();
  const drag = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [{ type: "drag", points: path }],
  });
  ok(drag, "drag path");
  const delivered = await eventually(
    async () => since(at, ["canvas_click", "canvas_drag", "canvas_up"]),
    (events) => events.some((item) => item.name === "canvas_up"),
    "drag delivered",
  );
  const down = delivered.find((item) => item.name === "canvas_click");
  const up = delivered.find((item) => item.name === "canvas_up");
  assert.ok(down && up, JSON.stringify(delivered));
  const near = (item: Json, point: { x: number; y: number }, tolerance = 3) =>
    Math.abs(Number(item.x) - Number(down?.x) - (point.x - path[0].x)) <=
      tolerance &&
    Math.abs(Number(item.y) - Number(down?.y) + (point.y - path[0].y)) <=
      tolerance;
  assert.ok(near(up, path[2]), JSON.stringify({ down, up }));
  // The drag passed through the middle point. Samples are 8 pt apart, and AppKit may coalesce
  // one of them, the vertex included (seen in a foreground run in a VM: every fourth sample
  // missing), so a sample within one step of the vertex counts.
  const throughMiddle = (item: Json) =>
    Math.abs(Number(item.x) - Number(down?.x) - (path[1].x - path[0].x)) <=
      12 &&
    Math.abs(Number(item.y) - Number(down?.y) + (path[1].y - path[0].y)) <= 4;
  assert.ok(
    delivered.some(
      (item) => item.name === "canvas_drag" && throughMiddle(item),
    ),
    JSON.stringify(delivered),
  );
  results.drag = {
    route: drag.data.steps[0].result?.drag,
    events: delivered.length,
  };

  // Invalid combinations refuse the whole batch before anything runs.
  await reset();
  observation = await observe();
  increment = element(observation, "AXButton", "Increment");
  start = await readState();
  const refusals: Record<string, string | undefined> = {};
  for (const [label, step] of [
    [
      "element and focused",
      { type: "click", elementId: increment.elementId, target: "focused" },
    ],
    [
      "drag point outside",
      {
        type: "drag",
        points: [path[0], { x: -5000, y: -5000 }],
      },
    ],
    [
      "drag points and coordinates",
      { type: "drag", points: path, x: path[0].x, y: path[0].y },
    ],
  ] as const) {
    const reply = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [{ type: "click", elementId: increment.elementId }, step],
    });
    assert.equal(reply.ok, false, label);
    refusals[label] = reply.error?.code;
  }
  assert.deepEqual(refusals, {
    "element and focused": "invalid_step",
    "drag point outside": "outside_app_window",
    "drag points and coordinates": "invalid_step",
  });
  await Bun.sleep(300);
  assert.equal((await readState()).count, start.count, "nothing ran");
  results.refusals = refusals;
  return results;
}
