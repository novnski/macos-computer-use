import {
  legacyBaselineSuites,
  productionAliases,
} from "./retained-suite-coverage.js";
// These lanes require explicit compiler shares, paired builds or a native display topology.
export const explicitSuites = new Set([
  // Intel/universal packaging is deferred by the macOS 27 Apple Silicon release scope.
  // Keep the suite available for a future explicit compatibility request.
  "universal",
  "inventory-identity-census",
  "bench",
  "rust-action-perf-main",
  "rust-action-perf",
  "rust-build-cache",
  "rust-capture-perf",
  "rust-capture-perf-contract",
  "rust-capture-displays",
  // Strict Agent Desk functionality is deferred from this release.
  "agent-desk",
  "agent-desk-crash",
  "rust-desktop-agent-desk",
  "rust-desktop-space-guard",
  "rust-start-window-wait-expiry",
  "rust-release-performance",
  "legacy-baseline-verification",
]);

export const allSuites: Record<string, string> = {
  universal: "bun run e2e:universal",
  "retained-contracts": "bun e2e/retained-contracts.ts",
  "eval-spend": "bun e2e/eval-spend.ts",
  "build-accounting": "python3 e2e/build-accounting.py",
  "marks-electron": "bun e2e/marks-electron.ts",
  "workflow-maintenance": "bun e2e/workflow-maintenance.ts",
  "workflow-prepared": "bun e2e/workflow-prepared.ts",
  "workflow-benchmark": "bun e2e/workflow-benchmark.ts",
  "rust-build-cache": "python3 e2e/rust-build-cache.py",
  "vm-workflow": "bun e2e/vm-workflow.ts",
  "benchmark-iteration": "bun e2e/benchmark-iteration.ts",
  // The manually approved call benchmark is excluded from ordinary coverage. Writes artifacts/bench-vm/result.json.
  // The folder is cleared first: a previous run's fixture-state.json named a dead fixture pid.
  bench:
    "rm -rf artifacts/bench-vm && MACOS_COMPUTER_USE_E2E_RUNTIME=legacy-baseline bun e2e/bench.ts --repeat 20 --label vm --out artifacts/bench-vm",
  "inventory-identity-census": "bun e2e/inventory-identity-census.ts",
  native: "bun run e2e",
  "native-daemon": "bun run e2e:native",
  paste: "bun e2e/paste.ts",
  intervention: "bun e2e/intervention.ts",
  coherence: "bun e2e/coherence.ts",
  permissions: "bun e2e/permissions.ts",
  "system-ui": "bun e2e/system-ui.ts",
  ocr: "bun e2e/ocr.ts",
  "ax-actions": "bun e2e/ax-actions.ts",
  waits: "bun e2e/waits.ts",
  "worker-health": "bun e2e/worker-health.ts",
  "rust-engine-loss": "bun e2e/rust-engine-loss.ts",
  blockers: "bun e2e/blockers.ts",
  topology: "bun e2e/topology.ts",
  "agent-desk": "bun e2e/agent-desk.ts",
  "agent-desk-crash": "bun e2e/agent-desk.ts crash",
  "agent-desk-guard": "bun e2e/agent-desk.ts guard",
  "agent-desk-exclusion": "bun e2e/agent-desk-exclusion.ts",
  "recording-idle-duration": "bun e2e/recording-idle-duration.ts",
  "lease-video": "bun e2e/lease-video.ts",
  "chromium-input": "bun e2e/chromium-input.ts",
  "setup-ui-preview": "bun e2e/rust-operator-ui.ts",
  runtime: "bun run e2e:runtime",
  documentation: "bun e2e/documentation.ts",
  cancellation: "bun run e2e:cancellation --native",
  "browser-host": "bun e2e/rust-browser-transport.ts",
  gateway: "bun e2e/gateway.ts --native",
  "gateway-rust": "bun e2e/gateway.ts --native --rust",
  "rust-app": "bun e2e/rust-app.ts",
  "rust-distribution": "bun e2e/rust-distribution.ts",
  "rust-distribution-upgrade": "bun e2e/rust-distribution.ts --no-capture",
  "rust-operator-ui": "bun e2e/rust-operator-ui.ts",
  "rust-distribution-installers": "bun e2e/rust-distribution-installers.ts",
  "rust-distribution-package": "bun e2e/rust-distribution-package.ts",
  "rust-browser-extension": "bun e2e/rust-browser-extension.ts",
  "rust-browser-transport": "bun e2e/rust-browser-transport.ts",
  "rust-browser-api": "bun e2e/rust-browser-api.ts",
  "rust-browser-resource-lifecycle":
    "bun e2e/rust-browser-resource-lifecycle.ts",
  "rust-foundation": "bun e2e/rust-foundation.ts",
  "rust-js": "bun e2e/rust-js.ts",
  "rust-js-images": "bun e2e/rust-js-images.ts",
  "rust-js-app": "bun e2e/rust-js-app.ts",
  "rust-presentation": "bun e2e/rust-js-app.ts --headed",
  "rust-js-native-cancel": "bun e2e/rust-engine-read-cancel.ts --javascript",
  "rust-telemetry": "bun e2e/rust-telemetry.ts",
  "rust-observe": "bun e2e/rust-observe.ts",
  "rust-capture": "bun e2e/rust-capture.ts",
  "restricted-prefix": "bun e2e/restricted-prefix.ts",
  "rust-capture-artifacts-followthrough":
    "bun e2e/rust-capture-artifacts-followthrough.ts",
  "rust-capture-artifacts": "bun e2e/rust-capture-artifacts.ts",
  "rust-cli-capture-artifacts": "bun e2e/rust-cli-capture-artifacts.ts",
  "rust-perception": "bun e2e/rust-perception.ts",
  "rust-search-projection": "bun e2e/rust-search-projection.ts",
  "rust-policy-cache": "bun e2e/rust-policy-cache.ts",
  "rust-display-capture": "bun e2e/rust-display-capture.ts",
  "rust-recording": "bun e2e/rust-recording.ts",
  "rust-capture-confirmation": "bun e2e/rust-capture-confirmation.ts",
  "rust-capture-displays": "bun e2e/rust-capture-displays.ts",
  "rust-capture-perf": "bun e2e/rust-capture-perf.ts",
  "rust-capture-perf-contract": "bun e2e/rust-capture-perf-contract.ts",
  "rust-blockers": "bun e2e/rust-blockers.ts",
  "rust-system-lifecycle": "bun e2e/rust-system-lifecycle.ts",
  "rust-start-window-wait": "bun e2e/rust-start-window-wait.ts",
  "rust-start-window-wait-expiry": "bun e2e/rust-start-window-wait.ts --expiry",
  "rust-system-authority-revoke": "bun e2e/rust-system-authority-revoke.ts",
  "rust-publication-authority": "bun e2e/rust-publication-authority.ts",
  "rust-late-ax-negatives": "bun e2e/rust-late-ax-negatives.ts",
  "rust-native-batch-transport": "bun e2e/rust-native-batch-transport.ts",
  "rust-retained-contracts": "bun e2e/rust-retained-contracts.ts",
  "rust-quit-protected": "bun e2e/rust-quit-protected.ts",
  "rust-desktop-surfaces": "bun e2e/rust-desktop-surfaces.ts",
  "rust-desktop-agent-desk":
    "bun e2e/rust-desktop-surfaces.ts --deferred-agent-desk",
  "rust-desktop-space-guard":
    "MACOS_COMPUTER_USE_E2E_FOREGROUND=1 bun e2e/rust-desktop-surfaces.ts",
  "rust-engine-lifecycle": "bun e2e/rust-engine-lifecycle.ts",
  "rust-startup-install-admission": "bun e2e/rust-startup-install-admission.ts",
  "rust-cli-session-enrollment": "bun e2e/rust-cli-session-enrollment.ts",
  "rust-release-performance": "bun e2e/rust-release-performance.ts",
  "legacy-baseline-verification":
    "MACOS_COMPUTER_USE_E2E_RUNTIME=legacy-baseline bun e2e/legacy-baseline-verification.ts",
  "rust-distractions": "bun e2e/rust-distractions.ts",
  "rust-lookalikes": "bun e2e/rust-lookalikes.ts",
  "rust-web-lookalikes": "bun e2e/rust-web-lookalikes.ts",
  "rust-press": "bun e2e/rust-press.ts",
  "rust-workflows": "bun e2e/rust-workflows.ts",
  "rust-saved-workflows": "bun e2e/rust-saved-workflows.ts",
  "rust-structured-actions": "bun e2e/rust-structured-actions.ts",
  "rust-native-compatibility": "bun e2e/rust-native-compatibility.ts",
  "rust-ax-primitives": "bun e2e/rust-ax-primitives.ts",
  "rust-values": "bun e2e/rust-values.ts",
  "rust-actions": "bun e2e/rust-actions.ts",
  "rust-set-value": "bun e2e/rust-set-value.ts",
  "rust-select-text": "bun e2e/rust-select-text.ts",
  "rust-insert-text": "bun e2e/rust-insert-text.ts",
  "rust-type-text": "bun e2e/rust-type-text.ts",
  "rust-type-text-d2": "bun e2e/rust-type-text-d2.ts",
  "rust-type-text-d3": "bun e2e/rust-type-text-d3.ts",
  "rust-read-budget": "bun e2e/rust-read-budget.ts",
  "rust-protected-target": "bun e2e/rust-protected-target.ts",
  "rust-blocklist": "bun e2e/rust-blocklist.ts",
  "rust-blocked-sites": "bun e2e/rust-blocked-sites.ts",
  "rust-intervention": "bun e2e/rust-intervention.ts",
  "rust-key": "bun e2e/rust-key.ts",
  "rust-action-settle": "bun e2e/rust-action-settle.ts",
  "rust-successor-faults": "bun e2e/rust-successor-faults.ts",
  "rust-action-perf-main":
    "rm -rf artifacts/rust-action-perf-main && bun e2e/rust-action-bench.ts --role main --out artifacts/rust-action-perf-main",
  "rust-action-perf":
    "rm -rf artifacts/rust-action-perf-candidate && bun e2e/rust-action-bench.ts --role candidate --out artifacts/rust-action-perf-candidate",
  "rust-engine-ipc": "bun e2e/rust-engine-ipc.ts",
  "rust-engine-deadline": "bun e2e/rust-engine-deadline.ts",
  "rust-engine-read-cancel": "bun e2e/rust-engine-read-cancel.ts",
  "rust-operator-state": "bun e2e/rust-operator-state.ts",
  "rust-focus-guard": "bun e2e/rust-focus-guard.ts",
  "rust-foreground-policy": "bun e2e/rust-foreground-policy.ts",
  "rust-dock-role-policy": "bun e2e/rust-dock-role-policy.ts",
  "rust-foreground-lease": "bun e2e/rust-foreground-lease.ts",
  "rust-key-window-lease": "bun e2e/rust-key-window-lease.ts",
  "rust-key-routing": "bun e2e/rust-key-routing.ts",
  "rust-menus": "bun e2e/rust-menus.ts",
  "rust-pointer-routing": "bun e2e/rust-pointer-routing.ts",
  "rust-drag-routing": "bun e2e/rust-drag-routing.ts",
  "rust-drag-foreground": "bun e2e/rust-drag-foreground.ts",
  "rust-drag-slider": "bun e2e/rust-drag-slider.ts",
  "rust-chromium-pointer": "bun e2e/rust-chromium-pointer.ts",
  "rust-scroll-routing": "bun e2e/rust-scroll-routing.ts",
  "rust-pointer-cleanup": "bun e2e/rust-pointer-cleanup.ts",
  "rust-pointer-foreground": "bun e2e/rust-pointer-foreground.ts",
  surfaces:
    "bun e2e/retained-contracts.ts --only surfaces && bun e2e/rust-browser-api.ts",
  transfers: "bun run e2e:transfers",
  browser:
    "bun e2e/retained-contracts.ts --only browser && bun e2e/rust-browser-api.ts",
  "target-stop":
    "bun e2e/retained-contracts.ts --only target-stop && bun e2e/rust-browser-api.ts",
  batch: "bun run e2e:batch",
  perception: "bun run e2e:perception",
  "perception-fingerprint": "bun e2e/perception-fingerprint.ts",
  "foreign-popup": "bun e2e/foreign-popup.ts",
  "native-actions": "bun run e2e:native-actions",
  consent: "bun run e2e:consent",
  activity: "bun run e2e:activity",
  interface: "bun run e2e:interface",
  workflows: "bun run e2e:workflows",
  teach: "bun run e2e:teach",
  "capture-privacy": "bun run e2e:capture-privacy",
  protocol: "bun run e2e:protocol",
  "structured-actions": "bun run e2e:structured-actions",
  marks: "bun run e2e:marks",
  "browser-features":
    "bun e2e/retained-contracts.ts --only browser-features && bun e2e/rust-browser-api.ts",
  cli: "bun run e2e:cli",
  installers: "bun e2e/rust-distribution-installers.ts",
  doctor: "bun run e2e:doctor",
  "cli-diagnostics": "bun e2e/cli-diagnostics.ts",
  lifecycle: "bun scripts/install.ts && bun run e2e:lifecycle",
};

for (const [name, command] of Object.entries({
  "browser-host": "bun e2e/browser-host.ts",
  browser: "bun e2e/browser.ts",
  "browser-features": "bun e2e/browser-features.ts",
  surfaces: "bun e2e/surfaces.ts",
  "target-stop": "bun e2e/target-stop.ts",
  "setup-ui-preview": "bun e2e/setup-ui.ts preview",
  installers: "bun e2e/installers.ts",
}))
  allSuites[`legacy-baseline-${name}`] =
    `MACOS_COMPUTER_USE_E2E_RUNTIME=legacy-baseline ${command}`;

export const performanceSuites = new Set([
  "bench",
  "rust-action-perf-main",
  "rust-action-perf",
  "rust-capture-perf",
  "rust-capture-perf-contract",
]);
// Suites for parked features (docs/CUT-LIST-DRAFT.md, decided 2026-11-10). They stay runnable
// by name, but they are not part of the ordinary release matrix and get no new work before 1.0.
export const parkedSuites = new Set([
  // JS runtime
  "rust-js",
  "rust-js-images",
  "rust-js-app",
  "rust-presentation",
  "rust-js-native-cancel",
  "runtime",
  "cancellation",
  "documentation",
  // Browser stack
  "rust-browser-extension",
  "rust-browser-transport",
  "rust-browser-api",
  "rust-browser-resource-lifecycle",
  "rust-blocked-sites",
  "transfers",
  // OCR and marks
  "ocr",
  "marks",
  "marks-electron",
  // Binary capture artifacts (still disabled in production)
  "rust-capture-artifacts-followthrough",
  "rust-capture-artifacts",
  "rust-cli-capture-artifacts",
  // Recording
  "recording-idle-duration",
  "lease-video",
  "rust-recording",
  // Workflows and teach
  "workflows",
  "rust-workflows",
  "rust-saved-workflows",
  "teach",
  // Scripts and shortcuts
  "structured-actions",
  "rust-structured-actions",
  // Parked read and window tools
  "system-ui",
  "topology",
  "activity",
  "rust-set-value",
  "rust-select-text",
  "rust-quit-protected",
  // Benchmark harness
  "eval-spend",
  "workflow-benchmark",
  "benchmark-iteration",
]);
export function ordinarySuites() {
  return Object.keys(allSuites).filter(
    (name) =>
      !parkedSuites.has(name) &&
      !explicitSuites.has(name) &&
      !legacyBaselineSuites.has(name) &&
      !productionAliases.has(name),
  );
}

export const suiteDependencies: Record<string, string[]> = {
  "rust-action-perf": ["rust-action-perf-main"],
  "rust-action-perf-main": ["rust-action-perf"],
  "rust-capture-perf": ["rust-capture-perf-contract"],
  "rust-capture-perf-contract": ["rust-capture-perf"],
};
export function expandSuites(names: string[]) {
  const result = new Set(names);
  for (const name of result)
    for (const dependency of suiteDependencies[name] ?? [])
      result.add(dependency);
  // Baseline must execute first in the paired action comparison.
  const suites = [...result];
  if (suites.includes("rust-action-perf-main")) {
    suites.splice(suites.indexOf("rust-action-perf-main"), 1);
    suites.splice(
      suites.indexOf("rust-action-perf"),
      0,
      "rust-action-perf-main",
    );
  }
  return suites;
}
