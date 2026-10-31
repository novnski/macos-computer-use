import assert from "node:assert/strict";
import type { BackgroundApp } from "./focus-guard.js";
export async function scenario40(suiteContext: {
  quitInstance: (which: "quit-clean" | "quit-dirty") => Promise<BackgroundApp>;
  observe: typeof import("./native-actions.js").observe;
  center: typeof import("./native-actions.js").center;
  find: typeof import("./native-actions.js").find;
  call: typeof import("./native-actions.js").call;
}) {
  const { quitInstance, observe, center, find, call } = suiteContext;

  const instance = await quitInstance("quit-clean");
  const o = await observe(String(instance.pid));
  const target = center(find(o, "Quit on press"));
  const reply = await call("macos_click", {
    observationId: o.observationId,
    ...target,
  });
  await instance.exited;
  const summary = String(
    (reply.data?.effect as { summary?: string } | undefined)?.summary ?? "",
  );
  assert.notEqual(reply.error?.code, "intervention_monitor_unavailable");
  assert.ok(
    reply.error?.code === "app_terminated" || /terminated/.test(summary),
    JSON.stringify(reply.error ?? reply.data).slice(0, 400),
  );
  return { code: reply.error?.code, summary };
}
