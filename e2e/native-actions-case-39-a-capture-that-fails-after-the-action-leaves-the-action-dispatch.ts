import assert from "node:assert/strict";
import type { BackgroundApp } from "./focus-guard.js";
export async function scenario39(suiteContext: {
  quitInstance: (which: "quit-clean" | "quit-dirty") => Promise<BackgroundApp>;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
  calls: typeof import("./native-actions.js").calls;
}) {
  const { quitInstance, observe, ok, calls } = suiteContext;

  const instance = await quitInstance("quit-clean");
  const o = await observe(String(instance.pid));
  const beforeCalls = calls.length;
  const data = await ok("macos_menu", {
    action: "invoke",
    observationId: o.observationId,
    path: ["Native Actions Fixture", "Quit Native Actions Fixture"],
    includeScreenshot: true,
  });
  await Promise.race([
    instance.exited,
    Bun.sleep(5_000).then(() => {
      throw new Error("quit fixture did not exit; do not replay");
    }),
  ]);
  assert.equal(data.status, "dispatched", JSON.stringify(data));
  const shot = data.screenshot as
    | { error?: { code: string }; data?: unknown }
    | undefined;
  assert.ok(shot?.error?.code, JSON.stringify(shot));
  assert.equal(shot.data, undefined, "failed capture contains no image data");
  const attempts = calls
    .slice(beforeCalls)
    .filter((entry) => entry.name === "macos_menu");
  assert.equal(
    attempts.length,
    1,
    "the quit menu request was issued exactly once",
  );
  const contentTypes = attempts[0]?.contentTypes as string[] | undefined;
  assert.ok(contentTypes);
  assert.equal(
    contentTypes.includes("image"),
    false,
    "failed capture emits no image block",
  );
  return { screenshot: shot, attempts: attempts.length, contentTypes };
}
