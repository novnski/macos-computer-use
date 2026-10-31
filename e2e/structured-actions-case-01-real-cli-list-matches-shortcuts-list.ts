import { execFileSync } from "node:child_process";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario1(suiteContext: {
  a: {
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
  firstKey: typeof import("./structured-actions.js").firstKey;
}) {
  const { a, records, check, firstKey } = suiteContext;

  const expected = execFileSync(
    "/usr/bin/shortcuts",
    ["list", "--show-identifiers"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
  const folders = execFileSync(
    "/usr/bin/shortcuts",
    ["list", "--folders", "--show-identifiers"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);
  const listed = await a.call("macos_shortcuts", { action: "list" });
  const rows = (listed.data.shortcuts as { id: string; name: string }[]) ?? [];
  records.realList = {
    count: listed.data.count,
    folders: listed.data.folders,
    source: listed.data.source,
  };
  check("list succeeds", listed.ok, listed.error);
  check(
    "every shortcut of the CLI listing is returned with its identifier",
    rows.length === expected.length &&
      expected.every((line) =>
        rows.some((row) => line === `${row.name} (${row.id})`),
      ),
    { returned: rows.length, cli: expected.length },
  );
  check(
    "folders match the CLI",
    ((listed.data.folders as unknown[]) ?? []).length === folders.length,
    { folders: listed.data.folders, cli: folders.length },
  );
  check(
    "the listing is labelled as data in both forms",
    firstKey(listed.data) === "dataNotice" &&
      listed.texts.some((text) => text.includes('"dataNotice"')),
  );
  check(
    "the real CLI is the source",
    listed.data.source === "/usr/bin/shortcuts",
  );
}
