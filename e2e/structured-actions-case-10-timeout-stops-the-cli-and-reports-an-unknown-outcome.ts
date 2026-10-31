import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario10(suiteContext: {
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  waitForPid: typeof import("./structured-actions.js").waitForPid;
  directory: typeof import("./structured-actions.js").directory;
  ids: typeof import("./structured-actions.js").ids;
  check: typeof import("./structured-actions.js").check;
  alive: typeof import("./structured-actions.js").alive;
}) {
  const { b, waitForPid, directory, ids, check, alive } = suiteContext;

  const started = Date.now();
  const result = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Sleep",
    timeoutMs: 1500,
  });
  const pid = await waitForPid(
    resolve(directory, `sleep-${ids.sleep}.pid`),
    100,
  );
  check(
    "shortcut_timeout with outcome unknown",
    result.error?.code === "shortcut_timeout" &&
      result.error?.details?.outcome === "unknown",
    result.error,
  );
  check(
    "the run ended within its budget plus the SIGTERM grace",
    Date.now() - started < 8000 &&
      Number(result.error?.details?.elapsedMs) < 4000,
    result.error?.details?.elapsedMs,
  );
  check("the CLI process is gone", pid > 0 && !alive(pid), { pid });
}
