import type { Json } from "./batch.js";
export async function scenario21(suiteContext: {
  element: typeof import("./batch.js").element;
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
  app: typeof import("./batch.js").app;
  timings: typeof import("./batch.js").timings;
}) {
  const { element, reset, observe, call, ok, app, timings } = suiteContext;

  const plan = (observation: Json) => {
    const increment = element(observation, "AXButton", "Increment").elementId;
    const noop = element(observation, "AXButton", "No-op").elementId;
    return [
      {
        tool: "macos_click",
        step: { type: "click", elementId: increment },
      },
      { tool: "macos_click", step: { type: "click", elementId: noop } },
      { tool: "macos_type_text", step: { type: "type_text", text: "abc" } },
      { tool: "macos_press_key", step: { type: "press_key", key: "left" } },
      {
        tool: "macos_click",
        step: { type: "click", elementId: increment },
      },
      { tool: "macos_click", step: { type: "click", elementId: noop } },
    ];
  };
  const rows: Record<string, unknown>[] = [];
  for (const settleMs of [undefined, 0] as const) {
    // Single calls: an agent must observe before each action (an action consumes its observation).
    await reset();
    let started = Date.now();
    const singleCalls: number[] = [];
    for (let index = 0; index < 6; index++) {
      const observation = await observe();
      const { tool, step } = plan(observation)[index];
      const { type: _type, ...args } = step as Record<string, unknown>;
      const result = await call(tool, {
        observationId: observation.observationId,
        ...args,
        ...(settleMs === undefined ? {} : { settleMs }),
      });
      ok(result, `${tool} single`);
      singleCalls.push(result.ms);
    }
    const singles = Date.now() - started;
    await reset();
    started = Date.now();
    const observation = await observe();
    const batch = await call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: plan(observation).map((item) => item.step),
      ...(settleMs === undefined ? {} : { settleMs }),
    });
    ok(batch, "batch");
    const batched = Date.now() - started;
    rows.push({
      settleMs: settleMs ?? "default (1000 cap)",
      steps: 6,
      singleCallsWallMs: singles,
      singleMcpCalls: 12,
      singleActionMs: singleCalls,
      batchWallMs: batched,
      batchMcpCalls: 2,
      batchNativeMs: batch.data.elapsedMs,
      perStepMs: batch.data.steps.map((step: Json) => step.elapsedMs),
      speedup: Number((singles / batched).toFixed(2)),
    });
  }
  timings.push(...rows);
  return { rows };
}
