// The user's blocked websites (Settings > Blocked in macOS Computer Use, docs/features/interface.md).
// The native host forwards the list with the pause state it already polls; the extension refuses
// any command for a tab whose URL matches, and opening or navigating to one. No prompt, ever.

let blockedSites: string[] = [];
/** Tab URLs (current or pending) kept from tab events, so a check is a map lookup. */
const tabUrls = new Map<number, string>();

export function setBlockedSites(sites: unknown) {
  blockedSites = Array.isArray(sites)
    ? sites.filter((site): site is string => typeof site === "string")
    : [];
}

export function trackTabs() {
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    const url = change.url ?? tab.pendingUrl ?? tab.url;
    if (url) tabUrls.set(tabId, url);
  });
  chrome.tabs.onCreated.addListener((tab) => {
    const url = tab.pendingUrl ?? tab.url;
    if (tab.id !== undefined && url) tabUrls.set(tab.id, url);
  });
  chrome.tabs.onRemoved.addListener((tabId) => tabUrls.delete(tabId));
}

/** The pattern that blocks `url`, if any. Hosts compare in punycode, as URL normalizes them. */
export function blockedBy(url: string | undefined): string | undefined {
  if (!url || !blockedSites.length) return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (!["http:", "https:", "ws:", "wss:", "ftp:"].includes(parsed.protocol))
    return;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  for (const pattern of blockedSites) {
    const wildcard = pattern.startsWith("*.");
    const body = wildcard ? pattern.slice(2) : pattern;
    const slash = body.indexOf("/");
    let patternHost: string;
    try {
      patternHost = new URL(`http://${slash < 0 ? body : body.slice(0, slash)}`)
        .hostname;
    } catch {
      continue;
    }
    const prefix = slash < 0 ? "" : body.slice(slash);
    const hostMatches = wildcard
      ? host === patternHost || host.endsWith(`.${patternHost}`)
      : host === patternHost || host === `www.${patternHost}`;
    const pathMatches =
      !prefix ||
      parsed.pathname === prefix ||
      parsed.pathname.startsWith(`${prefix}/`);
    if (hostMatches && pathMatches) return pattern;
  }
}

function refusal(pattern: string) {
  return new Error(
    `site_blocked_by_user: ${pattern} is on the user's Blocked Websites list in macOS Computer Use. Nothing was sent. Do not retry or work around it; only the user can change it, in Settings.`,
  );
}

/** Throws when the tab currently shows (or is loading) a blocked site. */
export async function assertTabAllowed(tabId: number) {
  if (!blockedSites.length) return;
  let url = tabUrls.get(tabId);
  if (url === undefined) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    url = tab?.pendingUrl ?? tab?.url;
    if (url) tabUrls.set(tabId, url);
  }
  const pattern = blockedBy(url);
  if (pattern) throw refusal(pattern);
}

/** Throws when opening or navigating to `url` would reach a blocked site. */
export function assertUrlAllowed(url: unknown) {
  const pattern = typeof url === "string" ? blockedBy(url) : undefined;
  if (pattern) throw refusal(pattern);
}
