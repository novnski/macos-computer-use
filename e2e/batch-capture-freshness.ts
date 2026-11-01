// A stopped batch may publish a validated capture made after its last dispatched input.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { element, eventually, ok } from "./batch-support.js";

export async function batchCaptureFreshness(context: {
  run: typeof import("./batch.js").run;
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  dir: typeof import("./batch.js").dir;
}) {
  const { run, reset, readState, observe, call, app, dir } = context;
  await run(
    "stopped batch keeps a capture after its last mutation",
    async () => {
      await reset();
      const before = await readState();
      const observed = await observe();
      const target = element(observed, "AXButton", "Target");
      const oldIncrement = element(observed, "AXButton", "Increment");
      const result = await call("macos_batch", {
        app: app(),
        observationId: observed.observationId,
        steps: [
          {
            type: "click",
            elementId: element(observed, "AXButton", "Remove target").elementId,
          },
          { type: "capture" },
          { type: "click", elementId: target.elementId },
        ],
      });
      assert.equal(result.ok, false);
      assert.equal(
        result.error?.code,
        "stale_target",
        JSON.stringify(result.error),
      );
      assert.equal(result.error?.details?.reason, "vanished");
      assert.equal(result.data.steps[0].status, "dispatched");
      assert.equal(result.data.steps[1].status, "captured");
      assert.equal(result.data.steps[1].observationValid, true);
      assert.equal(result.data.steps[2].status, "failed");
      const capture = result.data.steps[1].capture;
      assert.equal(capture.coherence.mode, "validated_before_after");
      assert.equal(result.data.requiresObservation, false);
      assert.equal(result.data.observationId, capture.observationId);
      assert.notEqual(capture.observationId, observed.observationId);
      const block = result.content?.[capture.screenshot.contentIndex];
      assert.equal(block?.type, "image");
      const png = Buffer.from(block?.data ?? "", "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      await writeFile(resolve(dir, "stopped-batch-fresh-capture.png"), png);
      const removed = await eventually(
        readState,
        (value) =>
          value.events.filter((event) => event.name === "target_removed")
            .length >
          before.events.filter((event) => event.name === "target_removed")
            .length,
        "fixture removed the target",
      );
      assert.equal(
        removed.events.filter((event) => event.name === "target_removed")
          .length,
        before.events.filter((event) => event.name === "target_removed")
          .length + 1,
      );
      assert.equal(
        removed.events.filter((event) => event.name === "target_pressed")
          .length,
        before.events.filter((event) => event.name === "target_pressed").length,
      );
      assert.equal(removed.count, before.count);
      const stale = await call("macos_click", {
        observationId: observed.observationId,
        elementId: oldIncrement.elementId,
      });
      assert.equal(stale.ok, false);
      assert.equal(stale.error?.code, "stale_observation");
      assert.equal((await readState()).count, before.count);
      const increment = element(capture, "AXButton", "Increment");
      ok(
        await call("macos_click", {
          observationId: capture.observationId,
          elementId: increment.elementId,
        }),
        "distinct action using the published post-mutation capture",
      );
      const after = await eventually(
        readState,
        (value) => value.count === before.count + 1,
        "fresh capture authorizes the distinct increment",
      );
      return {
        batch: result.data,
        fixtureCount: after.count,
        priorCount: before.count,
      };
    },
  );
}
