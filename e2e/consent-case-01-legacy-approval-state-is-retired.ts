import { execFileSync } from "node:child_process";
import type { Client } from "@modelcontextprotocol/client";
import type { Elicitation } from "./consent.js";
export async function scenario1(suiteContext: {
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
  records: typeof import("./consent.js").records;
  check: typeof import("./consent.js").check;
  domain: typeof import("./consent.js").domain;
}) {
  const { a, records, check, domain } = suiteContext;

  const status = await a.call("macos_consent");
  records.status = status.data;
  check(
    "approval authority is the harness",
    status.data.approvalAuthority === "harness",
    status,
  );
  check(
    "the harness mode is not guessed",
    status.data.harnessMode === "unknown",
    status.data,
  );
  check(
    "legacy ConsentEnforced=true cannot enable a second gate",
    (status.data.settings as Record<string, unknown>).enforced === false,
  );
  check(
    "there are no app grants or pending prompts",
    (status.data.pending as unknown[]).length === 0 &&
      ((status.data.session as Record<string, unknown>).grants as unknown[])
        .length === 0,
  );
  const stored = execFileSync("defaults", ["read", domain, "ConsentEnforced"], {
    encoding: "utf8",
  }).trim();
  check(
    "legacy settings are retained for rollback, not rewritten",
    stored === "1",
    stored,
  );
}
