import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Sensitive-site guard: tab inputs on banking, payment, password-manager and account-security
 * pages are refused with `sensitive_site_requires_user` unless a consent provider approves.
 * Reads stay allowed. The list is the built-in defaults plus the user's own file.
 */

export type SensitiveRule = {
  entry: string;
  host: string;
  port?: string;
  path: string;
  source: "default" | "user";
};
export type SensitiveDecision =
  | "allow_once"
  | "allow_session"
  | "deny"
  | "timeout"
  | "unavailable";
/**
 * Asks the user about one action on a sensitive page. Implementations own any memory of
 * "for this session" answers; this module asks for every action and caches nothing.
 * The worker-owned consent prompt (consent-safety branch) is meant to implement this.
 */
export interface SensitiveSiteConsent {
  request(input: {
    url: string;
    host: string;
    rule: string;
    source: SensitiveRule["source"];
    action: string;
    taskId: string;
  }): Promise<SensitiveDecision>;
}
const unavailable: SensitiveSiteConsent = {
  request: async () => "unavailable",
};
let consent: SensitiveSiteConsent = unavailable;
/** Installs the consent provider; `undefined` restores the default (always refuse). */
export function setSensitiveSiteConsent(provider?: SensitiveSiteConsent) {
  consent = provider ?? unavailable;
}

/** Built-in starting point; users add and remove entries in their own file. */
export const defaultSensitiveSites = [
  // Payments and money transfer
  "paypal.com",
  "venmo.com",
  "cash.app",
  "wise.com",
  "revolut.com",
  "dashboard.stripe.com",
  "checkout.stripe.com",
  "buy.stripe.com",
  "connect.stripe.com",
  "js.stripe.com",
  "checkout.paddle.com",
  "squareup.com",
  "klarna.com",
  "affirm.com",
  "afterpay.com",
  "pay.google.com",
  "payments.google.com",
  "wallet.google.com",
  "pay.amazon.com",
  "amazon.com/cpe/yourpayments",
  "zellepay.com",
  "westernunion.com",
  "remitly.com",
  "payoneer.com",
  // Banks and brokers
  "chase.com",
  "bankofamerica.com",
  "wellsfargo.com",
  "citi.com",
  "citibank.com",
  "capitalone.com",
  "usbank.com",
  "pnc.com",
  "americanexpress.com",
  "discover.com",
  "schwab.com",
  "fidelity.com",
  "vanguard.com",
  "etrade.com",
  "robinhood.com",
  "ally.com",
  "sofi.com",
  "chime.com",
  "hsbc.com",
  "barclays.co.uk",
  "lloydsbank.com",
  "natwest.com",
  "santander.com",
  "ing.com",
  "n26.com",
  "monzo.com",
  "starlingbank.com",
  // Crypto exchanges
  "coinbase.com",
  "binance.com",
  "kraken.com",
  "crypto.com",
  "gemini.com",
  // Password managers
  "1password.com",
  "bitwarden.com",
  "lastpass.com",
  "dashlane.com",
  "keepersecurity.com",
  "nordpass.com",
  "proton.me/pass",
  "account.proton.me",
  // Account security and sign-in
  "accounts.google.com",
  "myaccount.google.com",
  "passwords.google.com",
  "appleid.apple.com",
  "account.apple.com",
  "iforgot.apple.com",
  "idmsa.apple.com",
  "account.microsoft.com",
  "account.live.com",
  "login.live.com",
  "login.microsoftonline.com",
  "mysignins.microsoft.com",
  "github.com/settings",
  "github.com/login",
  "github.com/sessions",
  "gitlab.com/-/profile",
  "gitlab.com/users/sign_in",
  "facebook.com/settings",
  "facebook.com/security",
  "accountscenter.facebook.com",
  "accountscenter.instagram.com",
  "x.com/settings",
  "twitter.com/settings",
  "linkedin.com/psettings",
  "id.atlassian.com",
  "login.yahoo.com",
  "signin.aws.amazon.com",
  "okta.com",
];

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
/** Defaults plus the user's file, re-read when its size or mtime changes. */
export function sensitiveSiteList() {
  const file = sensitiveSitesFile();
  let key = "missing";
  try {
    const info = statSync(file);
    key = `${info.size}:${info.mtimeMs}`;
  } catch {
    /* No user file: defaults only. */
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
  const defaults = defaultSensitiveSites
    .map((entry) => parseEntry(entry, "default") as SensitiveRule)
    .filter(
      (rule) =>
        !removals.has(
          `${rule.host}${rule.port ? `:${rule.port}` : ""}${rule.path}`,
        ),
    );
  cache = { file, key, rules: [...defaults, ...additions], warnings };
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

/**
 * Throws `sensitive_site_requires_user` for an input on a sensitive page unless the consent
 * provider approves this action. `urls` are the page and, when known, the target frame.
 */
export async function assertSensitiveAllowed(
  urls: (string | undefined)[],
  action: string,
  taskId: string,
) {
  for (const url of urls) {
    if (!url) continue;
    const rule = sensitiveSiteRule(url);
    if (!rule) continue;
    const host = new URL(url).hostname;
    let decision: SensitiveDecision;
    try {
      decision = await consent.request({
        url,
        host,
        rule: rule.entry,
        source: rule.source,
        action,
        taskId,
      });
    } catch {
      decision = "unavailable";
    }
    if (decision === "allow_once" || decision === "allow_session") continue;
    throw new Error(
      `sensitive_site_requires_user: ${host} matches the sensitive-site rule ${JSON.stringify(rule.entry)} (${rule.source === "default" ? "built-in list" : sensitiveSitesFile()}), so ${action} was not sent${decision === "deny" ? " (the user declined)" : decision === "timeout" ? " (nobody answered)" : ""}. Reads (snapshot, find, getAXState, screenshots, title, url, logs) stay allowed; ask the user to do this step or to confirm it.`,
    );
  }
}
