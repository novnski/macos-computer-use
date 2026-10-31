import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario6(suiteContext: {
  call: typeof import("./worker-health.js").call;
  one: Client;
  responsive: string;
  sleep: typeof import("./worker-health.js").sleep;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  two: Client;
  pid: number;
}) {
  const { call, one, responsive, sleep, clickIncrement, two } = suiteContext;

  const o = await call(one, "macos_observe", { app: responsive });
  const holding = call(one, "macos_batch", {
    app: responsive,
    observationId: o.data.observationId,
    steps: [{ type: "wait", ms: 3000 }],
  });
  await sleep(800);
  const click = await clickIncrement(two, responsive);
  const batch = await holding;
  assert.equal(batch.ok, true, JSON.stringify(batch.error));
  assert.equal(click.error?.code, "action_busy", JSON.stringify(click));
  const details = click.error?.details ?? {};
  assert.equal(details.holderPid, suiteContext.pid, JSON.stringify(details));
  assert.equal(details.method, "batch");
  assert.equal(details.client, "worker-health-one");
  assert.ok(details.heldMs >= 0 && details.heldMs < 4000);
  assert.equal(details.overdueMs, undefined);
  return { details, message: click.error?.message };
}
