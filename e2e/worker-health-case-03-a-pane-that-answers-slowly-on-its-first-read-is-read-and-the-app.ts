import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { Json } from "./worker-health.js";
export async function scenario3(suiteContext: {
  stopped: typeof import("./worker-health.js").stopped;
  call: typeof import("./worker-health.js").call;
  one: Client;
  target: string;
}) {
  const { call, one, target } = suiteContext;

  // 1.5 s for the first value read only: slow, not hung (review of 7015789).
  await suiteContext.stopped?.command("slowwindow 1.5 1");
  assert.ok(
    await suiteContext.stopped?.until((state) => Number(state.slowWindow) > 0),
  );
  const result = await call(one, "macos_observe", { app: target });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const elements = result.data.elements as Json[];
  assert.ok(
    elements.some((row) => row.description === "Slow Pane"),
    elements.map((row) => `${row.role}:${row.description}`).join(", "),
  );
  assert.equal(
    result.data.appUnresponsive,
    undefined,
    JSON.stringify(result.data.appUnresponsive),
  );
  return { ms: result.ms };
}
