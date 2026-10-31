import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario2(suiteContext: {
  call: typeof import("./worker-health.js").call;
  one: Client;
  target: string;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  two: Client;
  responsive: string;
}) {
  const { call, one, target, clickIncrement, two, responsive } = suiteContext;

  const paired = await call(one, "macos_observe", {
    app: target,
    includeScreenshot: true,
  });
  assert.equal(paired.ok, false, JSON.stringify(paired.data));
  assert.ok(paired.ms < 12000, `took ${paired.ms} ms`);
  const click = await clickIncrement(two, responsive);
  assert.equal(click.ok, true, JSON.stringify(click.error));
  return { paired: { code: paired.error?.code, ms: paired.ms } };
}
