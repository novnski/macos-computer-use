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

  const cases: [string, string, string, string][] = [
    [
      "applescript",
      'tell application "Finder" to get name',
      "script_target_refused",
      "another app",
    ],
    [
      "applescript",
      'tell application ("Fin" & "der") to get name',
      "script_target_refused",
      "a computed target",
    ],
    [
      "applescript",
      `tell application id "${scripted.id}"\n do shell script "echo hi"\nend tell`,
      "script_construct_refused",
      "do shell script",
    ],
    [
      "applescript",
      'use framework "Foundation"\nreturn 1',
      "script_construct_refused",
      "AppleScriptObjC",
    ],
    [
      "applescript",
      '«event sysoexec» "echo hi"',
      "script_construct_refused",
      "raw event codes",
    ],
    [
      "applescript",
      "current application's NSProcessInfo's processInfo()",
      "script_construct_refused",
      "current application",
    ],
    ["applescript", 'run script "1"', "script_construct_refused", "run script"],
    [
      "javascript",
      'Application("Finder").name()',
      "script_target_refused",
      "JXA another app",
    ],
    [
      "javascript",
      "Application.currentApplication()",
      "script_construct_refused",
      "currentApplication",
    ],
    [
      "javascript",
      'ObjC.import("Foundation")',
      "script_construct_refused",
      "the ObjC bridge",
    ],
    [
      "javascript",
      "const k = 'constr' + 'uctor'; [][k]",
      "script_construct_refused",
      "computed member access",
    ],
    [
      "javascript",
      "[]['constructor']",
      "script_construct_refused",
      "a refused literal key",
    ],
    ["javascript", "this['Ob' + 'jC']", "script_construct_refused", "this"],
    [
      "javascript",
      "\\u0024.NSString",
      "script_construct_refused",
      "escaped identifiers",
    ],
    [
      "javascript",
      "`${1}`",
      "script_construct_refused",
      "template substitutions",
    ],
    [
      "javascript",
      'const {["constructor"]: F} = function(){}',
      "script_construct_refused",
      "computed property keys",
    ],
  ];
  const results: Record<string, unknown>[] = [];
  for (const [language, script, code, label] of cases) {
    const result = await b.call("macos_script", {
      app: scripted.id,
      language,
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
