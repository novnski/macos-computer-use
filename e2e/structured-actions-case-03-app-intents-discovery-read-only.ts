import { readFileSync } from "node:fs";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario3(suiteContext: {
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
  scripted: typeof import("./structured-actions.js").scripted;
}) {
  const { a, records, check, firstKey, scripted } = suiteContext;

  const all = await a.call("macos_shortcuts", { action: "app_actions" });
  const list = (all.data.apps as { bundleId: string; actions: number }[]) ?? [];
  records.appIntentApps = list.map((row) => ({
    bundleId: row.bundleId,
    actions: row.actions,
  }));
  const notes = list.find((row) => row.bundleId === "com.apple.Notes");
  check(
    "apps with App Intents metadata are listed",
    all.ok && list.length > 0 && Boolean(notes),
    { count: list.length },
  );
  const metadata = JSON.parse(
    readFileSync(
      "/System/Applications/Notes.app/Contents/Resources/Metadata.appintents/extract.actionsdata",
      "utf8",
    ),
  ) as {
    actions: Record<
      string,
      { title?: { key?: string }; isDiscoverable?: boolean }
    >;
  };
  const discoverable = Object.entries(metadata.actions).filter(
    ([, action]) => action.isDiscoverable !== false,
  );
  const one = await a.call("macos_shortcuts", {
    action: "app_actions",
    app: "com.apple.Notes",
  });
  const actions =
    (one.data.actions as { identifier: string; title: string }[]) ?? [];
  records.notesActions = {
    count: actions.length,
    sample: actions.slice(0, 5),
    appShortcuts: (one.data.appShortcuts as unknown[])?.slice(0, 3),
    format: one.data.format,
  };
  check(
    "Notes' discoverable actions match its metadata file",
    actions.length === Math.min(200, discoverable.length) &&
      notes?.actions === Object.keys(metadata.actions).length,
    { returned: actions.length, file: discoverable.length },
  );
  const append = actions.find(
    (row) => row.identifier === "AppendToNoteLinkAction",
  );
  check(
    "an action carries its title from the metadata",
    append?.title === metadata.actions.AppendToNoteLinkAction?.title?.key,
    append,
  );
  check(
    "results say how actions can run and label app strings",
    String(one.data.howToRun).includes("macos_shortcuts") &&
      firstKey(one.data) === "dataNotice",
  );
  const none = await a.call("macos_shortcuts", {
    action: "app_actions",
    app: scripted.id,
  });
  check(
    "an app without App Intents metadata reports none",
    none.ok && none.data.available === false,
    none.data,
  );
}
