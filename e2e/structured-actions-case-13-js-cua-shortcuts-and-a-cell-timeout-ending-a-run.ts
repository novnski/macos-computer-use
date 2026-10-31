import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario13(suiteContext: {
  directory: typeof import("./structured-actions.js").directory;
  ids: typeof import("./structured-actions.js").ids;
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
  waitForPid: typeof import("./structured-actions.js").waitForPid;
  gone: typeof import("./structured-actions.js").gone;
  records: typeof import("./structured-actions.js").records;
}) {
  const { directory, ids, b, check, waitForPid, gone, records } = suiteContext;

  const pidFile = resolve(directory, `sleep-${ids.sleep}.pid`);
  await rm(pidFile, { force: true });
  const listed = await b.call("js", {
    code: "const listedShortcuts = await cua.shortcuts.list({emit:false}); nodeRepl.write(JSON.stringify({count: listedShortcuts.count, first: listedShortcuts.shortcuts[0]}));",
  });
  check(
    "cua.shortcuts.list",
    listed.texts.some((text) => text.includes('"count":9')),
    listed.texts,
  );
  const ran = await b.call("js", {
    code: 'const echoedShortcut = await cua.shortcuts.run("MCU Echo", {text: "from js", emit: false}); nodeRepl.write(echoedShortcut.output.text);',
  });
  check(
    "cua.shortcuts.run",
    ran.texts.some((text) => text.includes("echo:from js")),
    ran.texts,
  );
  const timedOut = await b.call("js", {
    code: 'await cua.shortcuts.run("MCU Sleep", {timeoutMs: 120000, emit: false});',
    timeout_ms: 2500,
  });
  const pid = await waitForPid(pidFile, 3000);
  const ended = await gone(pid, 6000);
  records.jsTimeout = { texts: timedOut.texts, pid };
  check("a js cell timeout ends the shortcut's CLI", ended, records.jsTimeout);
}
