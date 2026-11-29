import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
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

// The host renders all selected commands before one guest boot. Read the native
// deadline policy once per override for the entire selection.
let cachedLimits:
  | { override: string | undefined; ordinary: number; explicit: number }
  | undefined;
export function suiteTimeoutSeconds(name: string) {
  const override = process.env.MCU_VM_SUITE_TIMEOUT_SECONDS;
  if (!cachedLimits || cachedLimits.override !== override) {
    const output = execFileSync(
      resolve(import.meta.dir, "mcu-dev"),
      ["suite-limits"],
      {
        encoding: "utf8",
      },
    );
    const limits: { ordinary: number; explicit: number } = JSON.parse(output);
    cachedLimits = { ...limits, override };
  }
  return explicitSuites.has(name)
    ? cachedLimits.explicit
    : cachedLimits.ordinary;
}

/** The guest shell line for one suite; `prefix` holds outer-shell assignments it needs. */
export function boundedSuiteCommand(
  name: string,
  command: string,
  prefix = "",
) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${prefix}./dist/mcu-dev suite-timeout ${suiteTimeoutSeconds(name)} ${quote(name)} ${quote(command)}`;
}
