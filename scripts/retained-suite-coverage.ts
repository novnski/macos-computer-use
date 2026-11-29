// A legacy pass is a comparison result. Only the named production suites can replace it.
import inventory from "../contracts/verification/retained-suites.json" with {
  type: "json",
};

export const retainedSuiteCoverage = inventory.coverage;

export const legacyBaselineSuites = new Set(
  retainedSuiteCoverage.map((row) => `legacy-baseline-${row.legacy}`),
);
legacyBaselineSuites.add("legacy-baseline-verification");
export const productionAliases: Set<string> = new Set(
  retainedSuiteCoverage.map((row) => row.legacy),
);
export const acceptedReleaseScope = inventory.scope;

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
