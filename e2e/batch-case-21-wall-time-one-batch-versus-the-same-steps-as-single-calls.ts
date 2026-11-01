import assert from "node:assert/strict";
import type { Json } from "./batch.js";

export async function scenario21(suiteContext: {
  element: typeof import("./batch.js").element;
  reset: typeof import("./batch.js").reset;
  observe: typeof import("./batch.js").observe;
  readState: typeof import("./batch.js").readState;
  eventually: typeof import("./batch.js").eventually;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
  app: typeof import("./batch.js").app;
  timings: typeof import("./batch.js").timings;
}) {
  const {
    element,
    reset,
    observe,
    readState,
    eventually,
    call,
    ok,
    app,
    timings,
  } = suiteContext;
  // The old mixed No-op default scenario cannot complete safely under Rust's adaptive
  // successor rule. It is superseded and its timings are not comparable to this sequence.
  const plan = (observation: Json) => {
    const increment = element(observation, "AXButton", "Increment").elementId;
    const field = element(observation, "AXTextField").elementId;
    return [
      {
        tool: "macos_set_value",
        step: { type: "set_value", elementId: field, text: "Ada" },
      },
      { tool: "macos_click", step: { type: "click", elementId: increment } },
      {
        tool: "macos_set_value",
        step: { type: "set_value", elementId: field, text: "Ada Lovelace" },
      },
      { tool: "macos_click", step: { type: "click", elementId: increment } },
      {
        tool: "macos_set_value",
        step: { type: "set_value", elementId: field, text: "Complete" },
      },
      { tool: "macos_click", step: { type: "click", elementId: increment } },
    ];
  };
  async function verify(
    before: Awaited<ReturnType<typeof readState>>,
    label: string,
  ) {
    await eventually(
      readState,
      (state) =>
        state.events
          .slice(before.events.length)
          .filter((event) => event.name === "increment").length >= 3,
      `${label}: fixture increments`,
    );
    await Bun.sleep(300);
    const after = await readState();
    const increments = after.events
      .slice(before.events.length)
      .filter((event) => event.name === "increment");
    assert.equal(increments.length, 3, `${label}: exactly three increments`);
    assert.deepEqual(
      increments.map((event) => event.fieldValue),
      ["Ada", "Ada Lovelace", "Complete"],
    );
    assert.equal(after.count, before.count + 3, `${label}: exact count`);
    assert.equal(after.name, "Complete", `${label}: final value`);
    return {
      countBefore: before.count,
      countAfter: after.count,
      increments,
      finalName: after.name,
    };
  }

  await reset();
  const singleBefore = await readState();
  let started = Date.now();
  const singleCalls: number[] = [];
  for (let index = 0; index < 6; index++) {
    const observation = await observe();
    const { tool, step } = plan(observation)[index];
    const { type: _type, ...args } = step as Record<string, unknown>;
    const result = await call(tool, {
      observationId: observation.observationId,
      ...args,
    });
    ok(result, `${tool} single`);
    singleCalls.push(result.ms);
  }
  const singles = Date.now() - started;
  const singleEvidence = await verify(singleBefore, "single calls");

  await reset();
  const batchBefore = await readState();
  started = Date.now();
  const observation = await observe();
  const batch = await call("macos_batch", {
    app: app(),
    observationId: observation.observationId,
    steps: plan(observation).map((item) => item.step),
  });
  ok(batch, "changed-only batch");
  const batched = Date.now() - started;
  assert.equal(batch.data.status, "completed");
  assert.deepEqual(
    batch.data.steps.map((step: Json) => step.status),
    Array(6).fill("dispatched"),
  );
  const batchEvidence = await verify(batchBefore, "batch");
  const row = {
    scenario: "changed-only, default settle",
    priorMixedNoopScenario: "superseded; timings incomparable",
    steps: 6,
    singleCallsWallMs: singles,
    singleMcpCalls: 12,
    singleActionMs: singleCalls,
    batchWallMs: batched,
    batchMcpCalls: 2,
    batchNativeMs: batch.data.elapsedMs,
    perStepMs: batch.data.steps.map((step: Json) => step.elapsedMs),
    speedup: Number((singles / batched).toFixed(2)),
    singleEvidence,
    batchEvidence,
  };
  timings.push(row);
  return { row };
}
