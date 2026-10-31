import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { Json } from "./batch.js";
import { foregroundSkipReason, foregroundTests } from "./focus-guard.js";
export async function scenario20(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  call: typeof import("./batch.js").call;
  app: typeof import("./batch.js").app;
  eventually: typeof import("./batch.js").eventually;
  menuTool: typeof import("./batch.js").menuTool;
}) {
  const {
    reset,
    readState,
    observe,
    element,
    call,
    app,
    eventually,
    menuTool,
  } = suiteContext;

  if (!foregroundTests)
    return { skipped: `${foregroundSkipReason} (opens the status menu)` };
  const attempts: Json[] = [];
  for (let attempt = 0; attempt < 4; attempt++) {
    await reset();
    const start = await readState();
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    // The session's native connection is FIFO. Read its PID before starting the batch;
    // requesting it during the batch waits for completion and presses Stop too late.
    const permissionsNow = await call("macos_permissions");
    const pending = call("macos_batch", {
      app: app(),
      observationId: observation.observationId,
      steps: [
        { type: "click", elementId: increment.elementId },
        { type: "wait", ms: 4000 },
        { type: "click", elementId: increment.elementId },
      ],
    });
    await eventually(
      readState,
      (value) => value.count === start.count + 1,
      "first step ran",
    );
    const pressed = JSON.parse(
      spawnSync(
        menuTool,
        [
          "menu",
          String(permissionsNow.data.pid),
          "Batch Fixture",
          "Stop using Batch Fixture",
        ],
        { encoding: "utf8" },
      ).stdout || "{}",
    );
    if (!pressed.ok) {
      await pending;
      return {
        blocked: `status menu could not be pressed: ${JSON.stringify(pressed).slice(0, 300)}`,
      };
    }
    const result = await pending;
    try {
      assert.equal(
        result.error?.code,
        "app_stopped_by_user",
        JSON.stringify(result.error),
      );
      assert.deepEqual(
        result.data.steps.map((step: Json) => step.status),
        ["dispatched", "failed", "not_executed"],
      );
      assert.equal((await readState()).count, start.count + 1);
    } finally {
      await call("turn_ended");
    }
    attempts.push({ attempt, error: result.error });
  }
  return { attempts };
}
