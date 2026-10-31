import type { Client } from "@modelcontextprotocol/client";
import type { Elicitation } from "./consent.js";
import { frontmostApp } from "./focus-guard.js";
export async function scenario9(suiteContext: {
  axRun: typeof import("./consent.js").axRun;
  records: typeof import("./consent.js").records;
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
  check: typeof import("./consent.js").check;
  key: typeof import("./consent.js").key;
}) {
  const { axRun, records, a, check, key } = suiteContext;

  const front = frontmostApp();
  const hotkey = axRun(["hotkey", String(front.pid)]);
  records.hotkey = hotkey;
  const feedback = await a.call("macos_feedback");
  check("Stop pauses computer use", feedback.data.paused === true, feedback);
  const refused = await a.call("macos_observe", { app: key("devtools") });
  check(
    "paused worker refuses new work",
    refused.error?.code === "operator_paused",
    refused,
  );
  check(
    "abort chord is consumed",
    hotkey.controlSeen === true && hotkey.chordKeyDownSeen === false,
    hotkey,
  );
}
