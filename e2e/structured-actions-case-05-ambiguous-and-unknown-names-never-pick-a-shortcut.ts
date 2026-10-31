import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario5(suiteContext: {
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
  fakeRuns: typeof import("./structured-actions.js").fakeRuns;
  ids: typeof import("./structured-actions.js").ids;
}) {
  const { b, check, fakeRuns, ids } = suiteContext;

  const twin = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Twin",
  });
  check(
    "duplicate names fail shortcut_ambiguous",
    twin.error?.code === "shortcut_ambiguous",
    twin.error,
  );
  const near = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Ech",
  });
  check(
    "a near name fails shortcut_not_found with suggestions",
    near.error?.code === "shortcut_not_found" &&
      JSON.stringify(near.error?.details?.suggestions).includes("MCU Echo"),
    near.error,
  );
  check(
    "neither ran",
    fakeRuns(ids.twinA) + fakeRuns(ids.twinB) + fakeRuns(ids.echo) === 0,
  );
}
