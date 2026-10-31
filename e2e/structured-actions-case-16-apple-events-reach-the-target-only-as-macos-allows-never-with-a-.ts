import type { Client } from "@modelcontextprotocol/client";
import type { CallResult } from "./structured-actions.js";
export async function scenario16(suiteContext: {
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
  records: typeof import("./structured-actions.js").records;
  check: typeof import("./structured-actions.js").check;
  scriptValue: typeof import("./structured-actions.js").scriptValue;
}) {
  const { b, scripted, records, check, scriptValue } = suiteContext;

  // macOS decides: the helper and the fixtures are signed by the same team (signForTests),
  // which macOS reported as authorized; an ad-hoc signed fixture reported not_determined
  // (docs/features/structured-actions.md, Verification). Either way nothing may prompt.
  const probe = await b.call("macos_script", {
    app: scripted.id,
    script: "return 0",
  });
  const status = (probe.data.automation as { status?: string })?.status;
  records.automationStatus = status;
  check(
    "the Automation status for the target is reported without asking",
    typeof status === "string" &&
      (probe.data.automation as { prompted?: boolean })?.prompted === false,
    probe.data.automation,
  );
  const event = await b.call("macos_script", {
    app: scripted.id,
    script: `tell application id "${scripted.id}" to get name of window 1`,
  });
  records.automationEvent = event.ok ? event.data : event.error;
  const events = (
    event.ok ? event.data.events : event.error?.details?.events
  ) as { delivered?: number; addressTypes?: string[] } | undefined;
  records.addressTypes = events?.addressTypes;
  if (status === "authorized") {
    check(
      "an authorized target receives the event and its answer returns as data",
      event.ok &&
        scriptValue(event) === "Consent structured" &&
        events?.delivered === 1,
      event.ok ? event.data.result : event.error,
    );
  } else {
    check(
      "an unapproved target fails automation_permission_required with macOS's question, nothing sent",
      event.error?.code === "automation_permission_required" &&
        String(event.error?.details?.prompt).includes(
          "“macOS Computer Use Scripts” wants access to control",
        ) &&
        event.error?.details?.outcome === "none" &&
        events?.delivered === 0,
      event.error,
    );
  }
  const jxa = await b.call("macos_script", {
    app: scripted.id,
    language: "javascript",
    script: `Application("${scripted.id}").windows[0].name()`,
  });
  records.jxaEvent = jxa.ok ? jxa.data : jxa.error;
  check(
    status === "authorized"
      ? "JXA events reach an authorized target the same way"
      : "JXA events to an unapproved target are refused the same way",
    status === "authorized"
      ? jxa.ok && scriptValue(jxa) === "Consent structured"
      : jxa.error?.code === "automation_permission_required",
    jxa.ok ? jxa.data.result : jxa.error,
  );
}
