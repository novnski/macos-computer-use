import type { FixtureReport } from "./permissions.js";
export async function phase2(suiteContext: {
  first: Record<string, unknown>;
  evidence: typeof import("./permissions.js").evidence;
  check: typeof import("./permissions.js").check;
  atLeast: typeof import("./permissions.js").atLeast;
  capabilities: {
    schema: number;
    os: { name: string; version: string; build: string };
    arch: string;
    translated: boolean;
    entries: Record<
      string,
      {
        available: boolean;
        kind: string;
        resolution: string;
        since?: string;
        source: string;
        use: string;
        detail?: string;
      }
    >;
    available: string[];
    unavailable: string[];
  };
  second: Record<string, unknown>;
  blocked: typeof import("./permissions.js").blocked;
  launched: FixtureReport;
  client: typeof import("./permissions.js").client;
  version: typeof import("./permissions.js").version;
  machine: typeof import("./permissions.js").machine;
  workerSession: typeof import("./permissions.js").workerSession;
}) {
  const {
    first,
    evidence,
    check,
    atLeast,
    capabilities,
    second,
    blocked,
    launched,
    client,
    version,
    machine,
    workerSession,
  } = suiteContext;

  // Paste from Other Apps.
  const pasteboard = first.pasteboard as {
    available: boolean;
    behavior: string;
    raw: number | null;
    programmaticReads: string;
    settingsURL?: string;
    settingsPane?: string;
  };
  evidence.pasteboard = pasteboard;
  const behaviors: Record<string, number | null> = {
    not_applicable: null,
    default: 0,
    ask: 1,
    always_allow: 2,
    always_deny: 3,
  };
  check(
    "pasteboard availability follows macOS 15.4",
    pasteboard.available === atLeast("15.4"),
    pasteboard,
  );
  check(
    "pasteboard behavior is consistent with the raw value",
    pasteboard.behavior in behaviors
      ? behaviors[pasteboard.behavior] === pasteboard.raw
      : pasteboard.behavior === "unknown",
    pasteboard,
  );
  check(
    "pasteboard deep link names Privacy_Pasteboard",
    !pasteboard.available ||
      (pasteboard.settingsPane === "Privacy_Pasteboard" &&
        pasteboard.settingsURL ===
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Pasteboard"),
  );
  check(
    "capability entry agrees with pasteboard availability",
    capabilities.entries["NSPasteboard.accessBehavior"].available ===
      pasteboard.available,
  );
  check(
    "pasteboard availability agrees with independent selector metadata",
    pasteboard.available ===
      (atLeast("15.4") && launched.selectors["NSPasteboard.accessBehavior"]),
    {
      available: pasteboard.available,
      selectorPresent: launched.selectors["NSPasteboard.accessBehavior"],
    },
  );

  // Passive screen access.
  const screen = first.screenAccess as {
    passive: boolean;
    screenRecordingGrant: boolean;
    windowTitles: string;
    state: string;
    remoteDesktopPane: boolean;
    evidence: string;
  };
  evidence.screenAccess = screen;
  const expectedState = screen.screenRecordingGrant
    ? "granted"
    : screen.windowTitles === "visible"
      ? screen.remoteDesktopPane
        ? "possibly_remote_desktop"
        : "unknown"
      : screen.windowTitles === "hidden"
        ? "missing"
        : "unknown";
  check(
    "screenAccess is passive and labelled inferred",
    screen.passive === true && screen.evidence === "inferred",
  );
  check(
    "screenAccess grant matches the raw preflight field",
    screen.screenRecordingGrant === first.screenRecording,
  );
  check(
    "screenAccess state follows its evidence",
    screen.state === expectedState,
    screen,
  );
  check(
    "Remote Desktop pane follows macOS 15",
    screen.remoteDesktopPane === atLeast("15.0"),
  );
  const consentBefore = first.screenCapture as {
    state: string;
    checkedAt?: string;
  };
  const consentAfter = second.screenCapture as {
    state: string;
    checkedAt?: string;
  };
  check(
    "status reads never ran a capture check",
    consentBefore.checkedAt === consentAfter.checkedAt &&
      consentAfter.state === consentBefore.state &&
      (consentAfter.checkedAt === undefined ||
        consentAfter.checkedAt === consentBefore.checkedAt),
    { consentBefore, consentAfter },
  );
  const keepAlive = second.consentKeepAlive as
    | { pending: boolean; windowSeconds: number; exitDeferred: boolean }
    | undefined;
  // Pending follows the Rust confirmation evidence: an unresolved refusal or a visible prompt.
  const confirmation = consentAfter as {
    unresolved?: boolean;
    prompt?: string;
  };
  check(
    "consent keep-alive is reported and idle without a refused capture",
    keepAlive?.windowSeconds === 300 &&
      keepAlive.pending ===
        (confirmation.unresolved === true ||
          confirmation.prompt === "visible") &&
      keepAlive.exitDeferred === false,
    { keepAlive, confirmation },
  );
  blocked.push({
    check: "worker outlives a pending Screen Recording confirmation",
    reason:
      "Needs a real pending macOS confirmation; tests never raise one deliberately.",
  });
  const fixtureScreen = launched.screenAccess as {
    screenRecordingGrant: boolean;
    windowTitles: string;
    state: string;
  };
  if (fixtureScreen.screenRecordingGrant)
    blocked.push({
      check: "ungranted identity hides window titles",
      reason:
        "The fixture identity unexpectedly has Screen Recording; cannot observe the ungranted case.",
    });
  else if (fixtureScreen.windowTitles === "indeterminate")
    blocked.push({
      check: "ungranted identity hides window titles",
      reason: "No titled windows from other apps were on screen.",
    });
  else
    check(
      "ungranted identity: preflight false and titles hidden",
      fixtureScreen.windowTitles === "hidden" &&
        fixtureScreen.state === "missing",
      fixtureScreen,
    );
  if (first.screenRecording === true)
    check(
      "granted worker sees other apps' window titles",
      screen.windowTitles !== "hidden",
      screen,
    );

  // cua.getState() carries the capability summary.
  const state = await client.callTool({
    name: "js",
    arguments: {
      code: "const s = await cua.getState({emit:false}); nodeRepl.write('E2E:'+JSON.stringify(s.capabilities ?? null))",
      timeout_ms: 20000,
    },
  });
  const stateText = (state.content as { type: string; text?: string }[])
    .filter((item) => item.type === "text")
    .map((item) => item.text ?? "")
    .find((text) => text.startsWith("E2E:"));
  const summary = JSON.parse(stateText?.slice(4) ?? "null") as {
    os: string;
    arch: string;
    translated: boolean;
    available: string[];
    unavailable: string[];
  } | null;
  evidence.getStateCapabilities = summary;
  check(
    "cua.getState() includes the capability summary",
    summary !== null &&
      summary.os === version &&
      summary.arch === machine &&
      JSON.stringify(summary.available) ===
        JSON.stringify(capabilities.available) &&
      JSON.stringify(summary.unavailable) ===
        JSON.stringify(capabilities.unavailable),
    summary,
  );

  // Mandatory feedback: passive calls leave the menu-bar item hidden; a non-passive call runs
  // inside a feedback frame, so its session shows the item until the turn ends.
  const session = await workerSession();
  return { session };
}
