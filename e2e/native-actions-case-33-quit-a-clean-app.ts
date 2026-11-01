import assert from "node:assert/strict";
import type { BackgroundApp } from "./focus-guard.js";
export async function scenario33(suiteContext: {
  quitInstance: (which: "quit-clean" | "quit-dirty") => Promise<BackgroundApp>;
  ok: typeof import("./native-actions.js").ok;
}) {
  const { quitInstance, ok } = suiteContext;

  const instance = await quitInstance("quit-clean");
  const data = await ok("macos_quit_app", { app: String(instance.pid) });
  assert.equal(data.status, "terminated");
  assert.equal(data.forced, false);
  assert.equal(data.method, "menu");
  await instance.exited;
  return data;
}
