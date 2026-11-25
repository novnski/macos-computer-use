// A legacy pass is a comparison result. Only the named production suites can replace it.
export const retainedSuiteCoverage = [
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
  automation: "Native macOS tools and AppleScript",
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
      "rust-native-batch-transport",
      "rust-production",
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
