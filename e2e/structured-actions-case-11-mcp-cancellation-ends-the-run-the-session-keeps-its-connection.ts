import { resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario11(suiteContext: {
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
  waitForPid: typeof import("./structured-actions.js").waitForPid;
  check: typeof import("./structured-actions.js").check;
  alive: typeof import("./structured-actions.js").alive;
  gone: typeof import("./structured-actions.js").gone;
  records: typeof import("./structured-actions.js").records;
  outputOf: typeof import("./structured-actions.js").outputOf;
}) {
  const {
    directory,
    ids,
    b,
    waitForPid,
    check,
    alive,
    gone,
    records,
    outputOf,
  } = suiteContext;

  const controller = new AbortController();
  const pidFile = resolve(directory, `sleep-${ids.slow}.pid`);
  const pending = b
    .call(
      "macos_shortcuts",
      { action: "run", name: "MCU Slow", timeoutMs: 120000 },
      controller.signal,
    )
    .then(
      (result) => ({ result }),
      (error: unknown) => ({ error: String(error) }),
    );
  const pid = await waitForPid(pidFile, 10000);
  check("the slow shortcut started", pid > 0 && alive(pid));
  const cancelledAt = Date.now();
  controller.abort();
  const settled = await pending;
  const ended = await gone(pid, 5000);
  records.cancel = { settled, stopMs: Date.now() - cancelledAt };
  check("the CLI process ended after cancellation", ended, records.cancel);
  const after = await b.call("macos_shortcuts", {
    action: "run",
    name: "MCU Echo",
    text: "still here",
  });
  check(
    "the same session runs again",
    outputOf(after)?.text === "echo:still here",
    outputOf(after) ?? after.error,
  );
}
