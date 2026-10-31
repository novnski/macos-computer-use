import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { FixtureState } from "./batch.js";
export async function scenario18(suiteContext: {
  reset: typeof import("./batch.js").reset;
  readState: typeof import("./batch.js").readState;
  dir: typeof import("./batch.js").dir;
  bundle: typeof import("./batch.js").bundle;
  eventually: typeof import("./batch.js").eventually;
  call: typeof import("./batch.js").call;
  ok: typeof import("./batch.js").ok;
  observe: typeof import("./batch.js").observe;
  element: typeof import("./batch.js").element;
  app: typeof import("./batch.js").app;
}) {
  const {
    reset,
    readState,
    dir,
    bundle,
    eventually,
    call,
    ok,
    observe,
    element,
    app,
  } = suiteContext;

  await reset();
  const start = await readState();
  // A batch on a second fixture instance holds this server's native connection; observations are
  // per app, so the first instance's stays valid. (A wait no longer holds the connection: it runs
  // beside the session's other requests.)
  const holderState = resolve(dir, "holder.json");
  execFileSync("open", ["-g", "-n", bundle, "--args", holderState]);
  const holder = await eventually(
    () =>
      readFile(holderState, "utf8")
        .then((text) => JSON.parse(text) as FixtureState)
        .catch(() => ({ pid: 0 }) as FixtureState),
    (value) => value.pid > 0,
    "second fixture launch",
    10000,
  );
  try {
    await Bun.sleep(500);
    const held = await call("macos_observe", { app: String(holder.pid) });
    ok(held, "observe the second instance");
    const observation = await observe();
    const increment = element(observation, "AXButton", "Increment");
    const blocking = call("macos_batch", {
      app: String(holder.pid),
      observationId: held.data.observationId,
      steps: [{ type: "wait", ms: 1500 }],
    });
    await Bun.sleep(200);
    const controller = new AbortController();
    const queued = call(
      "macos_batch",
      {
        app: app(),
        observationId: observation.observationId,
        steps: [{ type: "click", elementId: increment.elementId }],
      },
      controller.signal,
    );
    await Bun.sleep(200);
    controller.abort();
    const [first, batch] = await Promise.all([blocking, queued]);
    ok(first, "the holding batch");
    assert.equal(batch.ok, false);
    await Bun.sleep(800);
    assert.equal((await readState()).count, start.count, "the batch never ran");
    // It was never sent, so its observation was not consumed.
    const single = await call("macos_click", {
      observationId: observation.observationId,
      elementId: increment.elementId,
    });
    ok(single, "observation still valid");
    return { holder: first.data?.status, batch: batch.error };
  } finally {
    await writeFile(`${holderState}.cmd.1`, "quit");
    await Bun.sleep(500);
    try {
      process.kill(holder.pid, 0);
      process.kill(holder.pid);
    } catch {}
  }
}
