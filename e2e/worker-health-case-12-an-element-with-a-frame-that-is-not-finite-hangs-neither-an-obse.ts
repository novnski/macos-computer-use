import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { Json } from "./worker-health.js";
export async function scenario12(suiteContext: {
  other: typeof import("./worker-health.js").other;
  call: typeof import("./worker-health.js").call;
  one: Client;
  responsive: string;
  clickIncrement: typeof import("./worker-health.js").clickIncrement;
  two: Client;
}) {
  const { call, one, responsive, clickIncrement, two } = suiteContext;

  await suiteContext.other?.command("nanwindow");
  assert.ok(
    await suiteContext.other?.until((state) => Number(state.nanWindow) > 0),
  );
  const windowId = Number((await suiteContext.other?.state())?.nanWindow);
  const plain = await call(one, "macos_observe", {
    app: responsive,
    windowId,
  });
  assert.equal(plain.ok, true, JSON.stringify(plain.error));
  const nan = (plain.data.elements as Json[]).find(
    (row) => row.description === "NaN Pane",
  );
  assert.ok(nan, "the NaN Pane is listed");
  assert.equal(nan.bounds, undefined, JSON.stringify(nan));
  const paired = await call(one, "macos_observe", {
    app: responsive,
    windowId,
    includeScreenshot: true,
  });
  assert.equal(paired.ok, true, JSON.stringify(paired.error));
  const click = await clickIncrement(two, responsive);
  assert.equal(click.ok, true, JSON.stringify(click.error));
  await suiteContext.other?.command("closenan");
  return { plainMs: plain.ms, pairedMs: paired.ms };
}
