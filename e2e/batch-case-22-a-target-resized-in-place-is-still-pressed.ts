export async function scenario22(suiteContext: {
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  command: typeof import("./batch.js").command;
  eventually: typeof import("./batch.js").eventually;
  readState: typeof import("./batch.js").readState;
  events: typeof import("./batch.js").events;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  ok: typeof import("./batch.js").ok;
}) {
  const {
    reset,
    observe,
    element,
    command,
    eventually,
    readState,
    events,
    call,
    app,
    ok,
  } = suiteContext;

  await reset();
  const observation = await observe();
  const target = element(observation, "AXButton", "Target");
  const widened = Date.now();
  await command("widen_target");
  await eventually(
    readState,
    (value) => events(value, "target_widened", widened).length > 0,
    "target widened",
  );
  const result = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: [{ type: "click", elementId: target.elementId }],
  });
  ok(result, "batch on the widened target");
  await eventually(
    readState,
    (value) =>
      events(value, "target_pressed", widened).length +
        events(value, "target_clicked", widened).length ===
      1,
    "the widened target pressed once",
  );
  return { observed: target.bounds };
}
