import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario18(suiteContext: {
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
  scriptValue: typeof import("./structured-actions.js").scriptValue;
  check: typeof import("./structured-actions.js").check;
  records: typeof import("./structured-actions.js").records;
}) {
  const { scripted, b, scriptValue, check, records } = suiteContext;

  const home = `${process.env.HOME}/`;
  // Round 3, dcd13aac: `path to` in a tell block went to the target and was refused.
  const cases: [string, string][] = [
    ["path to, at top level", "return POSIX path of (path to home folder)"],
    [
      "path to, inside a tell block to the target",
      `tell application id "${scripted.id}" to return POSIX path of (path to home folder)`,
    ],
    [
      "current date and offset inside a tell block",
      `tell application id "${scripted.id}"\nset d to current date\nreturn (offset of "b" in "abc") as text\nend tell`,
    ],
  ];
  const values: Record<string, unknown> = {};
  for (const [label, script] of cases) {
    const result = await b.call("macos_script", {
      app: scripted.id,
      script,
    });
    values[label] = result.ok ? scriptValue(result) : result.error;
    check(
      `allowed: ${label}`,
      result.ok &&
        (label.startsWith("path to")
          ? scriptValue(result) === home
          : scriptValue(result) === "2"),
      result.ok ? result.data.result : result.error,
    );
  }
  records.readOnlyAdditions = values;
  // Round 3, 5457a409 and 71479950: Finder's `application file` was refused as an application
  // reference. These names pass the static check. The first three end in a syntax error, so
  // nothing compiled from a dictionary the fixture lacks ever runs (no app is looked up).
  const classNames = [
    `tell application id "${scripted.id}" to exists application file "Keynote.app" +`,
    `tell application id "${scripted.id}" to exists application file id "com.apple.iWork.Keynote" +`,
    `tell application id "${scripted.id}" to count application processes +`,
    "return POSIX path of (path to application support from user domain)",
    `tell application id "${scripted.id}"\nignoring application responses\nget name\nend ignoring\nend tell`,
  ];
  const codes: unknown[] = [];
  for (const script of classNames) {
    const result = await b.call("macos_script", {
      app: scripted.id,
      script,
    });
    codes.push(result.ok ? "ok" : result.error?.code);
  }
  records.applicationClassNames = codes;
  check(
    "application file, application process, application support and application responses are not application references",
    codes.slice(0, 3).every((code) => code === "script_compile_error") &&
      codes[3] === "ok" &&
      codes[4] !== "script_target_refused",
    codes,
  );
  // A class word used as a name cannot reach the class-word skip (review of 56dc0c8): declaring
  // it is refused, and `tell application process` is still a reference.
  const named: [string, string][] = [
    [
      'property process : "Finder"\nset a to application process of me\ntell a\nget name\nend tell',
      "script_construct_refused",
    ],
    [
      'set process to "Finder"\ntell application process\nget name\nend tell',
      "script_construct_refused",
    ],
    [
      'set processes to "Finder"\ntell application processes to get name',
      "script_construct_refused",
    ],
    [
      'repeat with file in {"Finder"}\ntell application file to get name\nend repeat',
      "script_construct_refused",
    ],
    ["tell application process\nget name\nend tell", "script_target_refused"],
    // `of` after the class word on its own: a pipe-quoted name the declaration check skips.
    [
      'set |process| to "Finder"\nget name of (application process of me)',
      "script_target_refused",
    ],
    [
      'copy {"Finder"} to {process}\nget name of (application process of me)',
      "script_construct_refused",
    ],
  ];
  const namedCodes: unknown[] = [];
  for (const [script, code] of named) {
    const result = await b.call("macos_script", {
      app: scripted.id,
      script,
    });
    namedCodes.push(result.ok ? "ok" : result.error?.code);
    check(
      `refused before running: ${script.split("\n")[0]}`,
      result.error?.code === code && result.error?.details?.outcome === "none",
      result.error ?? result.data,
    );
  }
  records.classWordNames = namedCodes;
  // A record label is not a declaration: Finder's `set {name:n, file type:t} to …` idiom.
  const record = await b.call("macos_script", {
    app: scripted.id,
    script: 'set {name:n, file type:t} to {name:"a", file type:"b"}\nreturn n',
  });
  check(
    "a record label such as file type: is not refused as a declaration",
    record.error?.code !== "script_construct_refused",
    record.ok ? record.data.result : record.error,
  );
  const other = await b.call("macos_script", {
    app: scripted.id,
    script: 'tell application "Finder" to get name',
  });
  check(
    "another app is still refused",
    other.error?.code === "script_target_refused",
    other.error,
  );
}
