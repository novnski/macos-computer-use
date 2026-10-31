import assert from "node:assert/strict";
import type { Reply } from "./ax-actions.js";
export async function scenario26(suiteContext: {
  observe: typeof import("./ax-actions.js").observe;
  find: typeof import("./ax-actions.js").find;
  call: typeof import("./ax-actions.js").call;
  app: typeof import("./ax-actions.js").app;
  refused: typeof import("./ax-actions.js").refused;
  state: typeof import("./ax-actions.js").state;
  ok: typeof import("./ax-actions.js").ok;
  ranAfter: (
    count: number,
    name: string,
  ) => Promise<{ name: string; active: boolean; keyWindow: boolean }[]>;
}) {
  const { observe, find, call, app, refused, state, ok, ranAfter } =
    suiteContext;

  const o = await observe();
  const field = find(o, (item) => item.role === "AXTextField", "field");
  // The first step is dispatched, then its expectation is unmet: the batch stops there.
  const raw = await call("macos_batch", {
    app: app(),
    observationId: o.observationId,
    steps: [
      {
        type: "click",
        elementId: field.elementId,
        expect: { window: { title: "No Such Window" }, timeoutMs: 0 },
      },
      { type: "click", elementId: field.elementId },
    ],
  });
  // An error reply without structuredContent carries the result as JSON text.
  const text = (raw.data?.content as { text?: string }[] | undefined)?.[0]
    ?.text;
  const reply = (text ? JSON.parse(text) : raw) as Reply;
  const batch = reply.data as {
    status?: string;
    requiresObservation?: boolean;
    steps?: { status: string }[];
  };
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(batch.steps?.[0]?.status, "dispatched", JSON.stringify(batch));
  assert.equal(batch.requiresObservation, true, JSON.stringify(batch));
  const error = await refused(
    "macos_menu",
    { action: "invoke", app: app(), path: ["Actions", "Delegate Command"] },
    "observation_required",
  );
  await observe();
  const count = (await state()).invocations.length;
  await ok("macos_menu", {
    action: "invoke",
    app: app(),
    path: ["Actions", "Delegate Command"],
  });
  await ranAfter(count, "delegate");
  return { batch: batch.status, error };
}
