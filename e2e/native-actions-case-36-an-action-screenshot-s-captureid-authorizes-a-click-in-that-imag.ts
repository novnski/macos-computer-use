import assert from "node:assert/strict";
import type { Reply } from "./native-actions.js";
export async function scenario36(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  client: typeof import("./native-actions.js").client;
  center: typeof import("./native-actions.js").center;
  fixtureTime: typeof import("./native-actions.js").fixtureTime;
  ok: typeof import("./native-actions.js").ok;
  until: typeof import("./native-actions.js").until;
  eventsSince: typeof import("./native-actions.js").eventsSince;
}) {
  const { observe, find, client, center, fixtureTime, ok, until, eventsSince } =
    suiteContext;

  const o = await observe();
  const canvas = find(o, "Canvas");
  const raw = await client.callTool({
    name: "macos_click",
    arguments: {
      observationId: o.observationId,
      elementId: canvas.elementId,
      includeScreenshot: true,
    },
  });
  const reply = raw.structuredContent as Reply;
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const image = reply.data?.screenshot as {
    captureId: string;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { x: number; y: number; width: number; height: number };
  };
  const target = center(canvas);
  const t = await fixtureTime();
  await ok("macos_click", {
    observationId: image.captureId,
    x: ((target.x - image.bounds.x) * image.pixelWidth) / image.bounds.width,
    y: ((target.y - image.bounds.y) * image.pixelHeight) / image.bounds.height,
  });
  const clicks = await until(
    () => eventsSince(t, ["canvas_click"]),
    (events) => events.length > 0,
    "canvas click through the captureId",
  );
  return { captureId: image.captureId, clicks: clicks.length };
}
