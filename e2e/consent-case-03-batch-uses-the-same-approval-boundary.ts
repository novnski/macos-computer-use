import type { Client } from "@modelcontextprotocol/client";
import type { Elicitation } from "./consent.js";
export async function scenario3(suiteContext: {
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
  fixtureState: typeof import("./consent.js").fixtureState;
  sleep: typeof import("./consent.js").sleep;
  check: typeof import("./consent.js").check;
}) {
  const { a, key, fixtureState, sleep, check } = suiteContext;

  const observed = await a.call("macos_observe", { app: key("plain") });
  const button = (
    observed.data.elements as { elementId: string; title: string }[]
  ).find((e) => e.title === "Press");
  const before = (await fixtureState("plain")).presses;
  const batch = await a.call("macos_batch", {
    app: key("plain"),
    observationId: observed.data.observationId,
    steps: [{ type: "click", elementId: button?.elementId }],
  });
  await sleep(100);
  check(
    "a host-dispatched batch reaches its fixture",
    batch.ok && (await fixtureState("plain")).presses === before + 1,
    batch,
  );
}
