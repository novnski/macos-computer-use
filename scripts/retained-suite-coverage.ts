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
    pending: [
      "Retained locator/method/array/frame/tab closures across returned cells and ended tasks need an exact production assertion map",
    ],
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
    pending: [
      "Deliberate trace truncation or buffer-full assertion",
      "Forced recording crowding/copy timing oracle",
      "Native helper restart interrupts trace and recording",
      "Foreign JavaScript session discovery and ownership refusal",
    ],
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
    pending: [
      "Complete scenario-by-scenario mapping of the retained browser surface suite",
    ],
  },
  {
    legacy: "target-stop",
    production: ["rust-browser-api", "rust-operator-ui"],
    contracts: [
      "operator per-app Stop",
      "surviving unrelated session",
      "retained browser handle invalidation",
    ],
    pending: [
      "Per-app Stop cancels only its owned browser operations while the unrelated session remains usable",
    ],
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
export const productionAliases: Set<string> = new Set(
  retainedSuiteCoverage.map((row) => row.legacy),
);
export const acceptedReleaseScope = {
  signing:
    "Local development-signed Rust bundle; public notarization is excluded",
  displays:
    "VM coverage; physical rotation and mixed-density hardware matrix are excluded",
  javascript:
    "Documented and exercised APIs; arbitrary native Node addons are excluded",
  universal:
    "Prebuilt universal bundle; Rosetta absence is a blocked prerequisite",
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
      "rust-browser-extension",
      "rust-perception",
      "rust-distribution",
      "rust-startup-install-admission",
      "rust-distribution-installers",
      "rust-operator-ui",
      "rust-native-compatibility",
      "rust-desktop-surfaces",
      "rust-structured-actions",
      "rust-saved-workflows",
      "rust-telemetry",
    ].includes(name)
  )
    return "migration-probe";
  return "production";
}
