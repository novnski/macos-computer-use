import type { Client } from "@modelcontextprotocol/client";
import { NativeError, NativeWorker } from "../src/native.js";
import type { Elicitation } from "./consent.js";
export async function scenario8(suiteContext: {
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
  workerPid: typeof import("./consent.js").workerPid;
}) {
  const { check, a } = suiteContext;

  const native = new NativeWorker();
  try {
    const result = await native
      .request("consent_answer", {
        requestId: "invented",
        nonce: "invented",
        decision: "allow_session",
      })
      .then(
        () => "accepted",
        (e) => (e instanceof NativeError ? e.code : String(e)),
      );
    check(
      "legacy consent writes are unsupported",
      result === "consent_not_supported",
      result,
    );
    const own = await a.call("macos_observe", {
      app: String(suiteContext.workerPid),
    });
    check(
      "worker UI remains protected",
      ["invalid_target", "consent_denied"].includes(own.error?.code ?? ""),
      own,
    );
  } finally {
    native.close();
  }
}
