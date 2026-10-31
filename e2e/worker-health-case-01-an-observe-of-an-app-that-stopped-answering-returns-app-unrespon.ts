import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
export async function scenario1(suiteContext: {
  call: typeof import("./worker-health.js").call;
  one: Client;
  target: string;
  sample: typeof import("./worker-health.js").sample;
  pid: number;
}) {
  const { call, one, target, sample } = suiteContext;

  const result = await call(one, "macos_observe", { app: target });
  if (result.ms > 10000) sample(suiteContext.pid, "observe");
  assert.equal(result.error?.code, "app_unresponsive", JSON.stringify(result));
  assert.ok(result.ms < 10000, `took ${result.ms} ms`);
  return { ms: result.ms, details: result.error?.details };
}
