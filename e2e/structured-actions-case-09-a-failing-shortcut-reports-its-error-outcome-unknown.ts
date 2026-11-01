import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario9(suiteContext: {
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
  const { b, check } = suiteContext;

  const failed = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Fail",
  });
  check(
    "shortcut_failed with stderr and outcome unknown",
    failed.error?.code === "shortcut_failed" &&
      String(failed.error?.details?.stderr).includes("failed on purpose") &&
      failed.error?.details?.outcome === "unknown",
    failed.error,
  );
}
