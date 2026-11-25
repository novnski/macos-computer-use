import registry from "./vm-suites.json" with { type: "json" };

// Registry rows are [suite name, guest command, optional ordinary-matrix exclusion].
export const allSuites: Record<string, string> = Object.fromEntries(
  registry.commands,
);
const namesIn = (category?: string) =>
  registry.commands
    .filter(([, , exclusion]) => exclusion === category)
    .map(([name]) => name);

export const guestTools = registry.guestTools;
export const explicitSuites = new Set(namesIn("explicit"));
export const parkedSuites = new Set(namesIn("parked"));
export const performanceSuites = new Set(registry.performance);
export const suiteDependencies: Record<string, string[]> =
  registry.dependencies;

export function uniqueSuites(names: string[]) {
  const selected = new Set(names);
  // A standalone compatibility alias keeps its historical receipt name.
  for (const [alias, canonical] of Object.entries(registry.aliases))
    if (selected.has(canonical)) selected.delete(alias);
  return [...selected];
}
export function ordinarySuites() {
  return uniqueSuites(namesIn());
}

export function expandSuites(names: string[]) {
  const result = new Set(uniqueSuites(names));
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
