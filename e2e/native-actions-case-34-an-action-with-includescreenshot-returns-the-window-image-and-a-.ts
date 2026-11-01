import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Reply } from "./native-actions.js";
export async function scenario34(suiteContext: {
  observe: typeof import("./native-actions.js").observe;
  find: typeof import("./native-actions.js").find;
  client: typeof import("./native-actions.js").client;
  ok: typeof import("./native-actions.js").ok;
  state: typeof import("./native-actions.js").state;
  until: typeof import("./native-actions.js").until;
  dir: typeof import("./native-actions.js").dir;
}) {
  const { observe, find, client, ok, state, until, dir } = suiteContext;

  const before = await state();
  const canvasEvents = (value: typeof before) =>
    value.events.filter((event) =>
      ["canvas_press", "canvas_click"].includes(event.kind),
    ).length;
  const o = await observe();
  const canvas = find(o, "Canvas").elementId;
  const started = performance.now();
  const raw = await client.callTool({
    name: "macos_click",
    arguments: {
      observationId: o.observationId,
      elementId: canvas,
      includeScreenshot: true,
    },
  });
  const reply = raw.structuredContent as Reply;
  const elapsedMs = performance.now() - started;
  let after = await state();
  let readbackError: string | undefined;
  if (reply.data?.dispatched === true) {
    try {
      after = await until(
        state,
        (value) => canvasEvents(value) > canvasEvents(before),
        "case34 canvas event",
        3000,
      );
    } catch (error) {
      readbackError = String(error);
      after = await state();
    }
  }
  const shotError = (
    reply.data?.screenshot as
      | { error?: { code?: string; replay?: boolean } }
      | undefined
  )?.error;
  const observations: unknown[] = [];
  if (shotError?.code === "observation_changed") {
    for (let i = 0; i < 2; i++) {
      try {
        const observation = await client.callTool({
          name: "macos_observe",
          arguments: {
            app: String(before.pid),
            format: "json",
            limit: 500,
            depth: 30,
          },
        });
        observations.push({
          isError: observation.isError,
          structured: observation.structuredContent,
        });
      } catch (error) {
        observations.push({ error: String(error) });
        break;
      }
    }
  }
  await writeFile(
    resolve(dir, "case34-action-capture-evidence.json"),
    JSON.stringify(
      {
        elapsedMs,
        originalObservationId: o.observationId,
        reply,
        contentTypes: raw.content.map((item) => item.type),
        before,
        after,
        readbackError,
        observations,
      },
      null,
      2,
    ),
  );
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  if (reply.data?.dispatched === true)
    assert.equal(
      canvasEvents(after) - canvasEvents(before),
      1,
      "case34 sends exactly one canvas action",
    );
  if (shotError) {
    assert.equal(
      shotError.code,
      "observation_changed",
      JSON.stringify(shotError),
    );
    assert.equal(shotError.replay, false);
    assert.equal(raw.content.filter((item) => item.type === "image").length, 0);
    assert.equal(reply.data?.requiresObservation, true);
  }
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
