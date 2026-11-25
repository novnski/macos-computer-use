import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario17(suiteContext: {
  scripted: typeof import("./structured-actions.js").scripted;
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
  records: typeof import("./structured-actions.js").records;
  helperProcesses: typeof import("./structured-actions.js").helperProcesses;
}) {
  const { scripted, b, check, records, helperProcesses } = suiteContext;

  const cases: [string, string, string][] = [
    [
      'tell application "Finder" to get name',
      "script_target_refused",
      "another app",
    ],
    [
      'tell application ("Fin" & "der") to get name',
      "script_target_refused",
      "a computed target",
    ],
    [
      `tell application id "${scripted.id}"\n do shell script "echo hi"\nend tell`,
      "script_construct_refused",
      "do shell script",
    ],
    [
      'use framework "Foundation"\nreturn 1',
      "script_construct_refused",
      "AppleScriptObjC",
    ],
    [
      '«event sysoexec» "echo hi"',
      "script_construct_refused",
      "raw event codes",
    ],
    [
      "current application's NSProcessInfo's processInfo()",
      "script_construct_refused",
      "current application",
    ],
    ['run script "1"', "script_construct_refused", "run script"],
    [
      'do JavaScript "1 + 2"',
      "script_construct_refused",
      "browser JavaScript execution",
    ],
  ];
  const results: Record<string, unknown>[] = [];
  for (const [script, code, label] of cases) {
    const result = await b.call("macos_script", {
      app: scripted.id,
      language: "applescript",
      script,
    });
    results.push({
      label,
      code: result.error?.code,
      construct: result.error?.details?.construct,
      line: result.error?.details?.line,
    });
    check(
      `refused: ${label}`,
      result.error?.code === code && result.error?.details?.outcome === "none",
      result.error,
    );
  }
  records.staticRefusals = results;
  check(
    "no helper was launched for refused scripts",
    helperProcesses().length === 0,
  );
}
