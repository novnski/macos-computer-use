import type { Client } from "@modelcontextprotocol/client";
import { queryWorker } from "../src/native.js";
import type { Elicitation } from "./consent.js";
export async function scenario5(suiteContext: {
  socket: typeof import("./consent.js").socket;
  sleep: typeof import("./consent.js").sleep;
  windows: typeof import("./consent.js").windows;
  check: typeof import("./consent.js").check;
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
}) {
  const { socket, sleep, windows, check, a } = suiteContext;

  await queryWorker("consent_open_apps", socket);
  await sleep(200);
  const list = windows();
  const view = list.find((w) => w.identifier === "consent-apps");
  check("capture privacy view remains available", !!view, list);
  check(
    "Ask/Always/Deny, tiers and elicitation controls are absent",
    !!view &&
      !view.items.some((x) =>
        /consent-(setting|decision|tier|dangerous|revoke)-/.test(
          x.identifier ?? "",
        ),
      ),
    view,
  );
  check(
    "no approval prompt was opened",
    !list.some((w) => w.identifier.startsWith("consent-prompt-")),
    list,
  );
  check(
    "MCP elicitation was never requested",
    a.elicitations.length === 0,
    a.elicitations,
  );
}
