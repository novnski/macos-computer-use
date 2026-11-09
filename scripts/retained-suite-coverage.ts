// A legacy pass is a comparison result. Only the named production suites can replace it.
export const retainedSuiteCoverage = [
  {
    legacy: "browser-host",
    production: ["rust-browser-transport", "rust-browser-extension"],
    contracts: [
      "Chromium framing",
      "private registry",
      "authenticated scope",
      "cancellation and events",
    ],
    pending: [],
  },
  {
    legacy: "browser",
    production: ["rust-browser-api"],
    contracts: [
      "native extension",
      "frame and element handles",
      "task lifetime and retained references",
    ],
    // e2e/rust-browser-retained-scenarios.ts retainedClosureScenarios: saved locator, bound method,
    // array element, frame, page and tab reused by a later cell (+6 clicks); a timer after a
    // returned or failed cell, a late request handler and a timer outliving js_reset deliver no
    // input. Any call such a callback makes must be background_work_refused; in the passing run
    // (2026-11-08T03-38-33-744Z) none of them ran at all, so no attempt was recorded.
    pending: [],
  },
  {
    legacy: "browser-features",
    production: ["rust-browser-api"],
    contracts: [
      "snapshots and stale refs",
      "secure values",
      "traces and network",
      "GIF playback and privacy",
      "isolated ownership",
    ],
    pending: [],
  },
  {
    legacy: "surfaces",
    production: ["rust-browser-api", "rust-browser-transport"],
    contracts: [
      "browser inventory",
      "navigation and frames",
      "dialogs",
      "clipboard and downloads",
    ],
    // Every e2e/surfaces.ts scenario and the production assertion that replaces it.
    scenarios: {
      "getBrowser by id, getTab by URL":
        "rust-browser-api getBrowser/tabs.get; surface cua.getTab({url}), getDefault",
      "tabs.list and user.openTabs":
        "surface listPage, user.openTabs, claimTab",
      "nameSession titles the tab group":
        "retained gaps: tab-group title read from the extension",
      "locator fill and click":
        "rust-browser-api getByLabel fill, getByRole click, page readback",
      "tab.url and tab.title": "retained gaps: tab.url()/tab.title()",
      "evaluate document.title": "parity evaluate cells",
      "unawaited call keeps the cell open":
        "retained gaps: unawaited waitForTimeout(220) cell >= 200 ms",
      "action issued before a throw completes":
        "retained gaps: unawaited dblclick then throw, doubled === 1",
      "caught vs unobserved locator timeout":
        "retained gaps: caught passes, unobserved fails locator_not_found",
      "timer click after return refused":
        "retainedClosureScenarios timer after return, no input",
      "console listener text": "compat page.on('console')",
      "dev.logs filter, levels, limit 0": "surface dev.logs cell",
      "visible DOM includes a frame":
        "retained gaps: get_visible_dom lists the child frame's button",
      "dom_cua click, cmd+A and type":
        "surface coordinate click, cmd+A, type (dom_cua shares the keypress binding)",
      "dom_cua id stale after a new read": "parity dom_cua stale cell",
      "elementInfo and elementScreenshot":
        "surface elementInfo/elementScreenshot cell",
      "waitForLoadState {state,timeoutMs}":
        "retained gaps: waitForLoadState({state,timeoutMs})",
      "coordinate media download": "retained gaps: cua.downloadMedia({x,y})",
      "prompt dialog pending and answered":
        "surface dialog cells: dialog_pending, accept text, dismiss",
      "capabilities list, unknown refused":
        "surface capability docs; retained gaps: unknown refused",
      "cdp readEvents cursor and filters":
        "retained gaps: readEvents afterSequence + methods",
      "viewport capability set and reset": "surface viewport capability cell",
      "history with from and queries":
        "surface history queries; retained gaps: from (epoch ms) honored",
      "clipboard text round trip":
        "rust-browser-api clipboard writeText/readText with pbpaste readback",
      "rich clipboard and invalid PNG":
        "services rich text/html; retained gaps: PNG item read back, invalid PNG refused",
      "clipboard served by the native owner":
        "services: clipboard bytes handled by the app engine (no legacy worker identity)",
      "tabs.new() without URL": "retained gaps: about:blank tab, then closed",
      screenshot:
        "rust-browser-api getScreenshot with password redaction pixel",
      "front page visibilityState":
        "legacy harness precondition (Playwright page in front), not a product contract",
    },
    pending: [],
  },
  {
    legacy: "target-stop",
    production: ["rust-browser-api", "rust-operator-ui"],
    contracts: [
      "operator per-app Stop",
      "surviving unrelated session",
      "retained browser handle invalidation",
    ],
    // e2e/rust-browser-target-stop.ts: stop_target for the browser bundle ends owner A's in-flight
    // loop with no later click, refuses owner B, leaves a native Finder session usable, and lets
    // a session started after Stop use the browser while the stopped owners stay blocked.
    pending: [],
  },
  {
    legacy: "setup-ui-preview",
    production: ["rust-app", "rust-operator-ui"],
    contracts: [
      "native setup and settings",
      "passive grant refresh",
      "no startup activation",
    ],
    pending: [],
  },
  {
    legacy: "installers",
    production: ["rust-distribution-installers"],
    contracts: [
      "seven clients",
      "exact backups",
      "idempotence and dry-run",
      "skills",
      "native host registration",
    ],
    pending: [],
  },
] as const;

export const legacyBaselineSuites = new Set(
  retainedSuiteCoverage.map((row) => `legacy-baseline-${row.legacy}`),
);
legacyBaselineSuites.add("legacy-baseline-verification");
export const productionAliases: Set<string> = new Set(
  retainedSuiteCoverage.map((row) => row.legacy),
);
export const acceptedReleaseScope = {
  signing:
    "Local development-signed Rust bundle; public notarization is excluded",
  displays:
    "VM coverage; physical rotation and mixed-density hardware matrix are excluded",
  agentDesk:
    "Excluded from this release. Ordinary coverage retains the unsupported/no-side-effects contract.",
  javascript:
    "Documented and exercised APIs; arbitrary native Node addons are excluded",
  universal:
    "macOS 27 Apple Silicon only; universal/Intel compatibility is excluded and available only by explicit suite selection",
} as const;

export function suiteSurface(name: string, runtime: string) {
  if (
    [
      "build-accounting",
      "workflow-maintenance",
      "workflow-prepared",
      "workflow-benchmark",
      "vm-workflow",
      "benchmark-iteration",
      "retained-contracts",
      "eval-spend",
    ].includes(name)
  )
    return "infrastructure";
  if (
    runtime === "legacy-baseline" ||
    legacyBaselineSuites.has(name) ||
    name === "bench"
  )
    return "legacy-baseline";
  if (
    name.startsWith("rust-") &&
    ![
      "rust-browser-api",
      "rust-browser-transport",
      "rust-native-batch-transport",
      "rust-browser-extension",
      "rust-perception",
      "rust-distribution",
      "rust-startup-install-admission",
      "rust-cli-session-enrollment",
      "rust-release-performance",
      "rust-distribution-installers",
      "rust-operator-ui",
      "rust-native-compatibility",
      "rust-desktop-surfaces",
      "rust-dock-role-policy",
      "rust-structured-actions",
      "rust-saved-workflows",
      "rust-telemetry",
    ].includes(name)
  )
    return "migration-probe";
  return "production";
}
