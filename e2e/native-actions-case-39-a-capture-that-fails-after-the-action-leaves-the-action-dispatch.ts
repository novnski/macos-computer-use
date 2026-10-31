import assert from "node:assert/strict";
import type { BackgroundApp } from "./focus-guard.js";
export async function scenario39(suiteContext: {
  quitInstance: (which: "quit-clean" | "quit-dirty") => Promise<BackgroundApp>;
  observe: typeof import("./native-actions.js").observe;
  ok: typeof import("./native-actions.js").ok;
}) {
  const { quitInstance, observe, ok } = suiteContext;

  const instance = await quitInstance("quit-clean");
  const o = await observe(String(instance.pid));
  const data = await ok("macos_menu", {
    action: "invoke",
    observationId: o.observationId,
    path: ["Native Actions Fixture", "Quit Native Actions Fixture"],
    includeScreenshot: true,
  });
  await instance.exited;
  assert.equal(data.status, "dispatched", JSON.stringify(data));
  const shot = data.screenshot as { error?: { code: string } } | undefined;
  assert.ok(shot?.error?.code, JSON.stringify(shot));
  return { screenshot: shot };
}
