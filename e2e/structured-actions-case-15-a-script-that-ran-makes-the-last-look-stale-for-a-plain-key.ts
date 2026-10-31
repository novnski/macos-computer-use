import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario15(suiteContext: {
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  scripted: typeof import("./structured-actions.js").scripted;
  check: typeof import("./structured-actions.js").check;
}) {
  const { b, scripted, check } = suiteContext;

  await b.call("macos_observe", { app: scripted.id, limit: 5 });
  const ran = await b.call("macos_script", {
    app: scripted.id,
    script: `tell application id "${scripted.id}"\n  return 6 * 7\nend tell`,
    summary: "Computes a number",
  });
  const key = await b.call("macos_press_key", {
    app: scripted.id,
    key: "return",
  });
  check(
    "a plain key after a script that ran waits for a look",
    ran.ok &&
      !key.ok &&
      key.error?.code === "observation_required" &&
      /a script ran in it/.test(String(key.error?.message)),
    key.ok ? key.data : key.error,
  );
}
