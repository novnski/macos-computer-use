import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario7(suiteContext: {
  apps: typeof import("./structured-actions.js").apps;
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  check: typeof import("./structured-actions.js").check;
}) {
  const { apps, b, check } = suiteContext;

  const target = String(apps.scripted.pid);
  await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Echo",
    text: "x",
  });
  const waiting = await b.call("macos_menu", {
    action: "invoke",
    app: target,
    path: ["No Such Menu", "No Such Command"],
  });
  check(
    "refused before anything is read or sent",
    waiting.error?.code === "observation_required",
    waiting.error,
  );
  await b.call("macos_observe", { app: target, limit: 5 });
  const after = await b.call("macos_menu", {
    action: "invoke",
    app: target,
    path: ["No Such Menu", "No Such Command"],
  });
  check(
    "after a look the command gets past the gate",
    after.error !== undefined && after.error.code !== "observation_required",
    after.error,
  );
}
