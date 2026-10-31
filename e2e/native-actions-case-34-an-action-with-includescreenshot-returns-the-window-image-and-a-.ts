import assert from "node:assert/strict";
import type { Reply } from "./native-actions.js";
export async function scenario34(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  client: typeof import("./native-actions.js").client;
  ok: typeof import("./native-actions.js").ok;
}) {
  const { observe, find, client, ok } = suiteContext;

  const o = await observe();
  const canvas = find(o, "Canvas").elementId;
  const raw = await client.callTool({
    name: "macos_click",
    arguments: {
      observationId: o.observationId,
      elementId: canvas,
      includeScreenshot: true,
    },
  });
  const reply = raw.structuredContent as Reply;
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const shot = reply.data?.screenshot as {
    contentIndex?: number;
    pixelWidth?: number;
    mimeType?: string;
  };
  const image = (raw.content as { type: string; data?: string }[])[
    shot?.contentIndex ?? -1
  ];
  assert.equal(image?.type, "image", JSON.stringify(shot));
  assert.ok((image?.data?.length ?? 0) > 1000);
  assert.ok(Number(shot.pixelWidth) > 0);
  // Its elements come with its ID (review of 4496d9b): the canvas click opened nothing new,
  // so these are the paired read's, not the action's new ones.
  const listed = (reply.data?.elements as string[] | undefined) ?? [];
  assert.ok(listed.length > 0, JSON.stringify(reply.data));
  // The paired read is the next observation: it authorizes the next action.
  const next = await ok("macos_click", {
    observationId: reply.data?.observationId,
    elementId: canvas,
  });
  return { screenshot: shot, next: next.status };
}
