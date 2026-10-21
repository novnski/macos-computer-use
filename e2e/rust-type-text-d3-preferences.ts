// Exact app-domain preferences are read independently of the Rust process under test.
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

export const keys = [
  "NSAutomaticSpellingCorrectionEnabled",
  "NSAutomaticTextReplacementEnabled",
  "NSAutomaticQuoteSubstitutionEnabled",
  "NSAutomaticDashSubstitutionEnabled",
  "NSAutomaticPeriodSubstitutionEnabled",
  "NSAutomaticCapitalizationEnabled",
  "WebAutomaticSpellingCorrectionEnabled",
  "WebAutomaticTextReplacementEnabled",
  "WebAutomaticQuoteSubstitutionEnabled",
  "WebAutomaticDashSubstitutionEnabled",
] as const;
export type DomainState = Record<string, string | null>;
export function preferences(binary: string) {
  const run = (mode: string, domain: string, ...args: string[]) =>
    execFileSync(binary, [mode, domain, ...args], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  return {
    read: (domain: string): DomainState =>
      JSON.parse(run("read", domain)) as DomainState,
    readKeys: (domain: string): DomainState =>
      JSON.parse(run("read-keys", domain)) as DomainState,
    seed: (domain: string) => run("seed", domain),
    reservedDomains: (): string[] =>
      JSON.parse(run("reserved-domains", "unused")) as string[],
    oversized: (domain: string, kind: "individual" | "aggregate") =>
      run("oversized-" + kind, domain),
    userChange: (domain: string) => run("user-change", domain),
    write: (domain: string, key: string, prior: string | null) =>
      run("write", domain, key, prior ?? "absent"),
    restore: (domain: string, snapshot: DomainState) => {
      for (const [key, prior] of Object.entries(snapshot))
        run("write", domain, key, prior ?? "absent");
    },
  };
}
export const sameDomain = (a: DomainState, b: DomainState) =>
  isDeepStrictEqual(a, b);

/** One journal's exact value-existence snapshot: null means the key was absent. */
export function journalPrior(value: unknown): string | null {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    !/^(?:[0-9a-f]{2})+$/.test(value) ||
    !value.startsWith(Buffer.from("bplist00").toString("hex"))
  )
    throw new Error("invalid D3 journal prior encoding");
  return value;
}
