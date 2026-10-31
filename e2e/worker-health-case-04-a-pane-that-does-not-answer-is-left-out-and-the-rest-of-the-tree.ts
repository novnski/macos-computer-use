import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/client";
import type { Json } from "./worker-health.js";
export async function scenario4(suiteContext: {
  stopped: typeof import("./worker-health.js").stopped;
  sleep: typeof import("./worker-health.js").sleep;
  call: typeof import("./worker-health.js").call;
  one: Client;
  target: string;
}) {
  const { sleep, call, one, target } = suiteContext;

  // 4 s for every value read: longer than the read and its one retry.
  await suiteContext.stopped?.command("slowwindow 4 0");
  await sleep(400);
  const result = await call(one, "macos_observe", { app: target });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const elements = result.data.elements as Json[];
  const titles = elements.map((row) => `${row.role}:${row.title}`);
  assert.ok(titles.includes("AXButton:Increment"), titles.join(", "));
  assert.equal(
    elements.some((row) => row.description === "Slow Pane"),
    false,
  );
  assert.ok(result.data.appUnresponsive?.timedOutReads >= 1);
  assert.ok(result.ms < 12000, `took ${result.ms} ms`);
  await suiteContext.stopped?.command("closeslow");
  // The app answers the queued reads before it reads its command file again.
  assert.ok(
    await suiteContext.stopped?.until((state) => state.slowWindow === 0, 20000),
  );
  return { ms: result.ms, appUnresponsive: result.data.appUnresponsive };
}
