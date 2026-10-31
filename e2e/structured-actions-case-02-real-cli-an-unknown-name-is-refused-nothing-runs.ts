import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario2(suiteContext: {
  a: {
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
  const { a, check } = suiteContext;

  const missing = `mcu-e2e-no-such-shortcut-${randomUUID()}`;
  const result = await a.call("macos_shortcuts", {
    action: "run",
    name: missing,
  });
  check(
    "unknown name fails shortcut_not_found, outcome none",
    result.error?.code === "shortcut_not_found" &&
      result.error?.details?.outcome === "none",
    result.error,
  );
}
