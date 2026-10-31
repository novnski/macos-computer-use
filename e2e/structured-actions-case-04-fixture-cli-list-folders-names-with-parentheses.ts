import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario4(suiteContext: {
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
  ids: typeof import("./structured-actions.js").ids;
}) {
  const { b, check, ids } = suiteContext;

  const listed = await b.call("macos_shortcuts", { action: "list" });
  const rows =
    (listed.data.shortcuts as {
      id: string;
      name: string;
      folder?: string;
    }[]) ?? [];
  check(
    "the fixture CLI is in use",
    listed.data.fixture === true,
    listed.data.source,
  );
  check(
    "a name with parentheses parses",
    rows.some(
      (row) => row.id === ids.parens && row.name === "Name (with) parens",
    ),
  );
  check(
    "folder membership is reported",
    rows.find((row) => row.id === ids.echo)?.folder === "MCU Fixture Folder",
  );
}
