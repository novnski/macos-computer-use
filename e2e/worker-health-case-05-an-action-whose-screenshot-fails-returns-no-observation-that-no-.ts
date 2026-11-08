import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { Json } from "./worker-health.js";
export async function scenario5(suiteContext: {
  call: typeof import("./worker-health.js").call;
  one: Client;
  target: string;
  stopped: typeof import("./worker-health.js").stopped;
}) {
  const { call, one, target } = suiteContext;

  // The click works; the paired read after it times out on the slow pane, which replaced
  // the action's next observation (review of 4496d9b).
  const o = await call(one, "macos_observe", { app: target });
  const button = (o.data.elements as Json[]).find(
    (row) => row.role === "AXButton" && row.title === "Increment",
  );
  await suiteContext.stopped?.command("slowwindow 4 0");
  assert.ok(
    await suiteContext.stopped?.until((state) => Number(state.slowWindow) > 0),
  );
  const click = await call(one, "macos_click", {
    observationId: o.data.observationId,
    elementId: button.elementId,
    includeScreenshot: true,
  });
  await suiteContext.stopped?.command("closeslow");
  assert.ok(
    await suiteContext.stopped?.until((state) => state.slowWindow === 0, 20000),
  );
  assert.equal(click.ok, true, JSON.stringify(click.error));
  assert.ok(click.data.screenshot?.error?.code, JSON.stringify(click.data));
  // No dead ID: the Rust result omits observationId where the Swift worker sent null.
  assert.equal(
    click.data.observationId ?? null,
    null,
    JSON.stringify(click.data),
  );
  assert.equal(click.data.requiresObservation, true);
  return { screenshot: click.data.screenshot, message: click.data.message };
}
