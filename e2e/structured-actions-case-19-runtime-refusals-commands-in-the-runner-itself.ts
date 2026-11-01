import type { Client } from "@modelcontextprotocol/client";
import { frontmostApp } from "./focus-guard.js";
import type { CallResult } from "./structured-actions.js";
export async function scenario19(suiteContext: {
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
  scriptValue: typeof import("./structured-actions.js").scriptValue;
}) {
  const { b, scripted, check, scriptValue } = suiteContext;

  const dialog = await b.call("macos_script", {
    app: scripted.id,
    script: 'display dialog "x"',
  });
  check(
    "display dialog is refused at runtime (script_event_refused)",
    dialog.error?.code === "script_event_refused" &&
      dialog.error?.details?.reason === "runner_command",
    dialog.error,
  );
  const clipboard = await b.call("macos_script", {
    app: scripted.id,
    script: "the clipboard",
  });
  check(
    "reading the clipboard is refused",
    clipboard.error?.code === "script_event_refused" &&
      clipboard.error?.details?.event === "Jons/gClp",
    clipboard.error,
  );
  // activate is answered as done without being sent: the script goes on, nothing comes forward.
  const activated = await b.call("macos_script", {
    app: scripted.id,
    script: `tell application id "${scripted.id}" to activate\nreturn 7`,
  });
  check(
    "activate is skipped, not refused, and the script goes on",
    activated.ok === true &&
      scriptValue(activated) === 7 &&
      JSON.stringify(
        (activated.data as { activationSkipped?: unknown }).activationSkipped,
      ).includes("misc/actv"),
    activated.error ?? activated.data,
  );
  check(
    "the skipped activate brought nothing forward",
    frontmostApp().bundleId !== scripted.id,
    frontmostApp(),
  );
  const allowed = await b.call("macos_script", {
    app: scripted.id,
    script:
      'log "hello from the script"\nset n to random number from 1 to 9\nreturn n',
  });
  const value = scriptValue(allowed);
  check(
    "allowlisted runner commands work and log lines are captured",
    allowed.ok &&
      typeof value === "number" &&
      value >= 1 &&
      value <= 9 &&
      JSON.stringify(allowed.data.logs).includes("hello from the script"),
    allowed.ok ? { value, logs: allowed.data.logs } : allowed.error,
  );
}
