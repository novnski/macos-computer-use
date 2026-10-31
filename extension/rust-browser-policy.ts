// Content policy parsing and URL matching shared by the scoped Rust browser dispatcher.
export type Rule = {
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
    return row;
  });
}
export function allowedUrl(value: string, policy: Rule[]) {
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
