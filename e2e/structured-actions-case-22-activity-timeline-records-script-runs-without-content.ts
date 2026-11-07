import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario22(suiteContext: {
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
  scripted: typeof import("./structured-actions.js").scripted;
}) {
  const { b, records, check, scripted } = suiteContext;

  // macos_activity returns the engine's rows: `operation`, `appName` and `errorCode`.
  const activity = await b.call("macos_activity", { limit: 500 });
  const runs = (
    (activity.data.entries as Record<string, unknown>[]) ?? []
  ).filter((entry) => entry.operation === "script_run");
  records.scriptActivity = runs;
  check(
    "script runs are recorded with summaries and outcomes, never script text or results",
    runs.some(
      (entry) =>
        entry.summary === "Computes a number" &&
        entry.appName === scripted.name,
    ) &&
      runs.some((entry) => entry.errorCode === "script_timeout") &&
      !JSON.stringify(runs).includes("6 * 7") &&
      !JSON.stringify(runs).includes("hello from the script"),
    runs.map((entry) => [entry.summary, entry.errorCode]),
  );
}
