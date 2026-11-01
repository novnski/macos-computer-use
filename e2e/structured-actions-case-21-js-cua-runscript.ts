import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario21(suiteContext: {
  b: {
    client: Client;
    call: (
      tool: string,
      args?: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<CallResult>;
    name: string;
  };
  scripted: typeof import("./structured-actions.js").scripted;
  check: typeof import("./structured-actions.js").check;
}) {
  const { b, scripted, check } = suiteContext;

  const result = await b.call("js", {
    code: `const ranScript = await cua.runScript(${JSON.stringify(scripted.id)}, "return 5 * 5", {emit: false}); nodeRepl.write(JSON.stringify(ranScript.result));`,
  });
  check(
    "cua.runScript returns the result",
    result.texts.some((text) => text.includes('"value":25')),
    result.texts,
  );
  check(
    "the cell is labelled as having read app content",
    result.texts[0]?.includes("untrusted data"),
    result.texts[0],
  );
}
