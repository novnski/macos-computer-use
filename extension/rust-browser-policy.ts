// Content policy parsing and URL matching shared by the scoped Rust browser dispatcher.
export type Rule = {
  origin?: "legacy" | "settings";
  entry?: string;
  host: string;
  port: number | null;
  path: string;
  subdomains: boolean;
  wwwAlias: boolean;
};
export class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
export function parseRules(value: unknown): Rule[] {
  if (!Array.isArray(value) || value.length > 6000)
    throw new Refusal("browser_policy_invalid");
  return value.map((raw) => {
    if (!raw || typeof raw !== "object")
      throw new Refusal("browser_policy_invalid");
    const row = raw as Rule;
    if (
      (row.entry !== undefined &&
        (typeof row.entry !== "string" || row.entry.length > 4096)) ||
      typeof row.host !== "string" ||
      !row.host ||
      row.host.length > 253 ||
      typeof row.path !== "string" ||
      row.path.length > 4096 ||
      typeof row.subdomains !== "boolean" ||
      typeof row.wwwAlias !== "boolean" ||
      (row.port !== null &&
        (!Number.isInteger(row.port) || row.port < 1 || row.port > 65535))
    )
      throw new Refusal("browser_policy_invalid");
    return { ...row, origin: row.origin === "legacy" ? "legacy" : "settings" };
  });
}
export function allowedUrl(value: string, policy: Rule[], allowLegacy = false) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Refusal("invalid_browser_url");
  }
  if (value === "about:blank") return;
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new Refusal("unsupported_browser_url");
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  for (const rule of policy) {
    if (allowLegacy && rule.origin === "legacy") continue;
    const matches =
      host === rule.host ||
      (rule.subdomains && host.endsWith(`.${rule.host}`)) ||
      (rule.wwwAlias && host === `www.${rule.host}`);
    if (
      matches &&
      (rule.port === null || rule.port === port) &&
      (!rule.path ||
        url.pathname === rule.path ||
        url.pathname.startsWith(`${rule.path}/`))
    )
      throw new Refusal("site_blocked_by_user");
  }
}

/** Only the legacy input-only file allows these statically known reads/navigation paths. */
export function legacyReadAllowed(
  operation: string,
  params: Record<string, unknown>,
): boolean {
  if (
    [
      "sensitive_site",
      "snapshot",
      "query",
      "screenshot",
      "info",
      "frame_tree",
      "logs",
      "goto",
      "back",
      "forward",
      "reload",
      "new_tab",
      "scroll",
      "snapshot_export",
      "download_media",
      "content_export",
      "trace_start",
      "trace_stop",
      "trace_status",
      "network_start",
      "network_stop",
      "network_summary",
      "recording_start",
      "recording_stop",
      "recording_status",
      "recording_frame",
      "service_read",
    ].includes(operation)
  )
    return true;
  if (operation === "locator")
    return [
      "count",
      "allTextContents",
      "allInnerTexts",
      "textContent",
      "innerText",
      "innerHTML",
      "inputValue",
      "getAttribute",
      "boundingBox",
      "isVisible",
      "isHidden",
      "isEnabled",
      "isDisabled",
      "isEditable",
      "isChecked",
      "resolve",
      "elementInfo",
      "probeOverlay",
      "scroll",
      "scrollBy",
      "ariaSnapshot",
    ].includes(String(params.method));
  if (operation === "input")
    return params.kind === "wheel" && params.reading === true;
  if (operation === "cdp")
    return /^(Accessibility\.(get|query)|DOM\.(get|describe|query|resolve|request|push|enable|disable)|DOMSnapshot\.|CSS\.(get|enable|disable)|Page\.(get|capture|navigate|reload|enable|disable)|Log\.|Network\.(get|enable|disable)|Runtime\.(enable|disable|getProperties|releaseObject)|Emulation\.(clear|canEmulate))/.test(
      String(params.method),
    );
  return false;
}

export function legacySiteMatch(
  value: string,
  policy: Rule[],
): Rule | undefined {
  const url = new URL(value),
    host = url.hostname.toLowerCase().replace(/\.+$/, ""),
    port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return policy.find(
    (rule) =>
      rule.origin === "legacy" &&
      (host === rule.host ||
        (rule.subdomains && host.endsWith(`.${rule.host}`)) ||
        (rule.wwwAlias && host === `www.${rule.host}`)) &&
      (rule.port === null || rule.port === port) &&
      (!rule.path ||
        url.pathname === rule.path ||
        url.pathname.startsWith(`${rule.path}/`)),
  );
}
