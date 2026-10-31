import type { Client } from "@modelcontextprotocol/client";
import type { Elicitation } from "./consent.js";
export async function scenario6(suiteContext: {
  fixtureState: typeof import("./consent.js").fixtureState;
  a: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
    ) => Promise<{
      ok: boolean;
      data: Record<string, unknown>;
      error:
        | { code: string; message: string; details?: Record<string, unknown> }
        | undefined;
      texts: string[];
      ms: number;
    }>;
    elicitations: Elicitation[];
    name: string;
  };
  key: typeof import("./consent.js").key;
  check: typeof import("./consent.js").check;
  settings: typeof import("./consent.js").settings;
  sleep: typeof import("./consent.js").sleep;
}) {
  const { fixtureState, a, key, check, settings, sleep } = suiteContext;

  const before = await fixtureState("plain");
  const capture = await a.call("macos_screenshot", { app: key("plain") });
  check(
    "fixture capture exists before the user blocks it",
    capture.ok,
    capture,
  );
  await settings({
    blockedApps: [{ key: key("plain"), name: "Consent Plain" }],
  });
  let refused = await a.call("macos_observe", { app: key("plain") });
  for (let i = 0; i < 12 && refused.error?.code !== "consent_denied"; i++) {
    await sleep(250);
    refused = await a.call("macos_observe", { app: key("plain") });
  }
  check(
    "explicit block is enforced without another prompt",
    refused.error?.code === "consent_denied" &&
      refused.error.details?.reason === "blocked_by_user",
    refused,
  );
  // An observation-free menu command names its app instead of an observation: the block applies
  // to it too, before its menus are read (review of 0d3c222).
  const command = await a.call("macos_menu", {
    action: "invoke",
    app: key("plain"),
    path: ["No Such Menu", "No Such Command"],
  });
  check(
    "an observation-free menu command on a blocked app is refused",
    command.error?.code === "consent_denied" &&
      command.error.details?.reason === "blocked_by_user",
    command,
  );
  check(
    "blocked fixture received nothing",
    (await fixtureState("plain")).field === before.field &&
      (await fixtureState("plain")).presses === before.presses,
  );
  const zoom = await a.call("macos_zoom", {
    imageRegion: { x: 0, y: 0, width: 32, height: 32 },
  });
  check(
    "a new user block also prevents reading retained capture pixels",
    zoom.error?.code === "consent_denied" &&
      zoom.error.details?.reason === "blocked_by_user",
    zoom,
  );
  await settings({});
}
