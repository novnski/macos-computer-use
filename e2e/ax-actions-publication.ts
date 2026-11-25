// Verify the raw capture and explicit observation contracts across independent native sessions.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { publicationProbe } from "./ax-actions-publication-probe.js";

type Context = {
  connectSession: typeof import("./ax-actions.js").connectSession;
  callOn: typeof import("./ax-actions.js").callOn;
  app: typeof import("./ax-actions.js").app;
  state: typeof import("./ax-actions.js").state;
  dir: string;
  root: string;
  socket: string;
};
export async function nativePublication(context: Context) {
  const { app, callOn, connectSession, state, dir, root, socket } = context;
  const mutator = await connectSession("native-publication-mutator");
  try {
    const receipt: Record<string, unknown>[] = [];
    const initial = await state();
    const assertNoInput = async (label: string) => {
      await Bun.sleep(150);
      const current = await state();
      assert.equal(current.field, initial.field, `${label}: field changed`);
      assert.deepEqual(
        current.invocations,
        initial.invocations,
        `${label}: menu invoked`,
      );
      assert.deepEqual(
        current.keyEvents,
        initial.keyEvents,
        `${label}: key event delivered`,
      );
    };
    const armFence = async () => {
      const observed = await callOn(mutator, "macos_observe", {
        app: app(),
        limit: 500,
      });
      assert.equal(observed.ok, true, JSON.stringify(observed));
      const windows = observed.data?.windows as
        | { windowId: number }[]
        | undefined;
      assert.ok(windows?.length, "fixture window not observed");
      const windowId = windows[0]?.windowId;
      assert.equal(typeof windowId, "number", "fixture window ID missing");
      const raised = await callOn(mutator, "macos_window", {
        app: app(),
        operation: "raise",
        windowId,
      });
      assert.equal(raised.ok, true, JSON.stringify(raised));
    };
    await publicationProbe({
      app,
      callOn,
      armFence,
      assertNoInput,
      receipt,
      root,
      socket,
    });
    await assertNoInput("native publication");
    const artifact = resolve(dir, "native-publication.json");
    await writeFile(
      artifact,
      JSON.stringify({ receipt, finalState: await state() }, null, 2),
    );
    return { artifact, cases: receipt.length };
  } finally {
    await mutator.close();
  }
}
