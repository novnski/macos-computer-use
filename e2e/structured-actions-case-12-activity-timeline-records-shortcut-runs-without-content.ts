import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario12(suiteContext: {
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  records: typeof import("./structured-actions.js").records;
  check: typeof import("./structured-actions.js").check;
}) {
  const { b, records, check } = suiteContext;

  // macos_activity returns the engine's rows: `operation`, `appName` and `errorCode`.
  const activity = await b.call("macos_activity", { limit: 500 });
  const runs = (
    (activity.data.entries as Record<string, unknown>[]) ?? []
  ).filter((entry) => entry.operation === "shortcut_run");
  records.shortcutActivity = runs;
  check(
    "shortcut runs are recorded by name with summaries and outcomes, never output",
    runs.some(
      (entry) =>
        entry.summary === "Echoes a test string" &&
        entry.appName === "Shortcuts: MCU Echo",
    ) &&
      runs.some(
        (entry) =>
          entry.errorCode === "shortcut_timeout" &&
          entry.appName === "Shortcuts: MCU Sleep",
      ) &&
      !JSON.stringify(runs).includes("echo:"),
    runs.map((entry) => [entry.appName, entry.summary, entry.errorCode]),
  );
}
