import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Explicit user site blocks. No built-in sensitive-site list or approval provider.
 * Legacy file/API names remain compatible; negative entries only retired built-in rules. */
export type SensitiveRule = {
  entry: string;
  host: string;
  port?: string;
  path: string;
  source: "user";
};
/** The user's file; MACOS_COMPUTER_USE_SENSITIVE_SITES points elsewhere (tests, managed Macs). */
export function sensitiveSitesFile() {
  return (
    process.env.MACOS_COMPUTER_USE_SENSITIVE_SITES ??
    join(
      homedir(),
      "Library/Application Support/macos-computer-use/sensitive-sites.txt",
    )
  );
}

function parseEntry(
  raw: string,
  source: SensitiveRule["source"],
): SensitiveRule | undefined {
  const entry = raw.trim().toLowerCase();
  if (!entry || /\s|[@\\]/.test(entry)) return undefined;
  let url: URL;
  try {
    url = new URL(`http://${entry.replace(/^[a-z]+:\/\//, "")}`);
  } catch {
    return undefined;
  }
  const host = url.hostname.replace(/^\*\./, "").replace(/\.$/, "");
  if (!host || host.startsWith(".") || url.search || url.hash) return undefined;
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return {
    entry: raw.trim(),
    host,
    ...(url.port ? { port: url.port } : {}),
    path,
    source,
  };
}

let cache:
  | { file: string; key: string; rules: SensitiveRule[]; warnings: string[] }
  | undefined;
/** Explicit user entries only, re-read when its size or mtime changes. */
export function sensitiveSiteList() {
  const file = sensitiveSitesFile();
  let key = "missing";
  try {
    const info = statSync(file);
    key = `${info.size}:${info.mtimeMs}`;
  } catch {
    /* No user file: no server-imposed site restrictions. */
  }
  if (cache && cache.file === file && cache.key === key) return cache;
  const warnings: string[] = [];
  const removals = new Set<string>();
  const additions: SensitiveRule[] = [];
  if (key !== "missing") {
    try {
      if (statSync(file).size > 1024 * 1024)
        throw new Error("larger than 1 MiB");
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      for (const [index, original] of lines.entries()) {
        const line = original.replace(/#.*/, "").trim();
        if (!line) continue;
        if (additions.length + removals.size >= 5000) {
          warnings.push(`line ${index + 1}: entry limit (5000) reached`);
          break;
        }
        const remove = line.startsWith("-");
        const rule = parseEntry(remove ? line.slice(1) : line, "user");
        if (!rule) {
          warnings.push(`line ${index + 1}: not a host[:port][/path] entry`);
          continue;
        }
        if (remove)
          removals.add(
            `${rule.host}${rule.port ? `:${rule.port}` : ""}${rule.path}`,
          );
        else additions.push(rule);
      }
    } catch (error) {
      // An unreadable list must never mean fewer protections: removals are ignored too.
      warnings.push(
        `${file} could not be read (${error instanceof Error ? error.message : String(error)}); using the built-in list only`,
      );
      removals.clear();
      additions.length = 0;
    }
  }
  cache = { file, key, rules: additions, warnings };
  return cache;
}

/** The most specific rule matching a page URL, if the page is sensitive. */
export function sensitiveSiteRule(url: string): SensitiveRule | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (!/^(https?|wss?):$/.test(parsed.protocol)) return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const port =
    parsed.port ||
    (parsed.protocol === "https:" || parsed.protocol === "wss:" ? "443" : "80");
  const path = parsed.pathname || "/";
  let best: SensitiveRule | undefined;
  for (const rule of sensitiveSiteList().rules) {
    if (host !== rule.host && !host.endsWith(`.${rule.host}`)) continue;
    if (rule.port && rule.port !== port) continue;
    if (
      rule.path !== "/" &&
      path !== rule.path &&
      !path.startsWith(`${rule.path}/`)
    )
      continue;
    const specificity = rule.host.length * 1000 + rule.path.length;
    const current = best ? best.host.length * 1000 + best.path.length : -1;
    if (specificity > current) best = rule;
  }
  return best;
}

/** Explicit user blocklists refuse without prompting; the harness owns tool approval. */
export async function assertSensitiveAllowed(
  urls: (string | undefined)[],
  action: string,
  _taskId: string,
) {
  for (const url of urls) {
    if (!url) continue;
    const rule = sensitiveSiteRule(url);
    if (!rule) continue;
    const host = new URL(url).hostname;
    throw new Error(
      "site_blocked_by_user: " +
        host +
        " matches the explicit site block " +
        JSON.stringify(rule.entry) +
        " (" +
        sensitiveSitesFile() +
        "), so " +
        action +
        " was not sent. Only the user can edit this blocklist; there is no server approval prompt.",
    );
  }
}
