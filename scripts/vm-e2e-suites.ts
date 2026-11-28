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
export const performanceSuites = new Set(registry.performance);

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
