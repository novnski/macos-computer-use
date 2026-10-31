// Bounded single-fetch collection; the parent retains policy and dispatch ownership.

import { Refusal } from "./rust-browser-policy";
import { stashBrowserBytes } from "./rust-browser-streams";
import type { BrowserContext, Reply } from "./rust-browser-types";
import { armDownload, cancelDownload, readDownload } from "./transfers";
export async function collectRustDownload(
  params: Record<string, unknown>,
  tabId: number,
  context: Pick<BrowserContext, "client" | "task" | "active">,
  check: () => Promise<unknown>,
  checkUrl: (url: string) => void,
  run: (operation: string) => Promise<Reply>,
  markDispatched: () => void,
): Promise<Reply> {
  if (typeof params.ref !== "string") throw new Refusal("invalid_input");
  let resolveReady: (value: Record<string, unknown>) => void = () => {},
    rejectReady: (error: Error) => void = () => {};
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const watcher = setInterval(() => {
    try {
      context.active();
    } catch {
      rejectReady(new Refusal("download_cancelled"));
    }
  }, 100);
  // Register a handler before arming: cancellation may reject while the click is pending.
  void ready.catch(() => {});
  try {
    await armDownload(
      tabId,
      context.client,
      context.task,
      typeof params.timeoutMs === "number" ? params.timeoutMs : 30000,
      (method, data) => {
        if (method.endsWith("downloadReady")) resolveReady(data);
        else rejectReady(downloadFailure(data.message));
      },
      async () => {
        await check();
      },
      (url) => allowDownloadUrl(url, checkUrl),
    );
    markDispatched();
    const clicked = await run("click");
    if (!clicked.ok) return clicked;
    const info = await ready;
    return await collectDownloadBody(info, tabId, context, check, checkUrl);
  } catch (error) {
    throw downloadFailure(error);
  } finally {
    clearInterval(watcher);
    await cancelDownload(tabId, context.client);
  }
}

export function allowDownloadUrl(url: string, checkUrl: (url: string) => void) {
  const parsed = new URL(url);
  if (parsed.protocol === "blob:") checkUrl(parsed.origin + "/");
  else if (parsed.protocol !== "data:") checkUrl(url);
}
export function downloadFilename(info: Record<string, unknown>) {
  const disposition = String(info.disposition ?? "");
  let name = typeof info.filename === "string" ? info.filename : "";
  if (!name) {
    const encoded = /filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(
      disposition,
    )?.[1];
    if (encoded)
      try {
        name = decodeURIComponent(encoded.trim());
      } catch {}
  }
  if (!name)
    name =
      /filename\s*=\s*"([^"]*)"/i.exec(disposition)?.[1] ??
      /filename\s*=\s*([^;]+)/i.exec(disposition)?.[1]?.trim() ??
      "";
  if (!name && typeof info.url === "string" && /^https?:/.test(info.url))
    try {
      name = decodeURIComponent(
        new URL(info.url).pathname.split("/").at(-1) ?? "",
      );
    } catch {}
  name = Array.from(name || "download", (c) =>
    c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || "/\\:".includes(c)
      ? "_"
      : c,
  )
    .join("")
    .replace(/^\.+/, "_")
    .trim();
  const chars = Array.from(name);
  while (new TextEncoder().encode(name).length > 180) {
    chars.pop();
    name = chars.join("");
  }
  return name && name !== ".download.json" ? name : "download";
}
export async function collectDownloadBody(
  info: Record<string, unknown>,
  tabId: number,
  context: Pick<BrowserContext, "client" | "task" | "active">,
  check: () => Promise<unknown>,
  checkUrl: (url: string) => void,
): Promise<Reply> {
  await check();
  if (typeof info.url !== "string") throw new Error("invalid download URL");
  allowDownloadUrl(info.url, checkUrl);
  if (typeof info.id !== "string") throw new Error("invalid download identity");
  const chunks: string[] = [];
  let bytes = 0;
  for (let i = 0; i < 512; i++) {
    await check();
    const part = (await readDownload(tabId, context.client, info.id).catch(
      async (error) => {
        await check();
        context.active();
        throw downloadFailure(error, "download_incomplete");
      },
    )) as {
      data?: string;
      base64Encoded?: boolean;
      eof?: boolean;
    };
    context.active();
    if (typeof part.data !== "string")
      throw new Error("invalid download chunk");
    const binary = part.base64Encoded
      ? atob(part.data)
      : new TextEncoder().encode(part.data);
    const length = binary.length;
    bytes += length;
    if (bytes > 64 * 1024 * 1024) throw new Refusal("download_too_large");
    let text = "";
    for (let at = 0; at < length; at += 8192)
      text +=
        typeof binary === "string"
          ? binary.slice(at, at + 8192)
          : String.fromCharCode(...binary.subarray(at, at + 8192));
    chunks.push(btoa(text));
    if (part.eof) {
      if (
        typeof info.expectedBytes === "number" &&
        info.expectedBytes !== bytes
      )
        throw new Refusal("download_incomplete");
      return {
        ok: true,
        data: {
          filename: downloadFilename(info),
          url: info.url ?? "",
          stream: stashBrowserBytes(tabId, context, chunks, bytes),
          bytes,
          delivery: "delivered_unverified",
        },
      };
    }
  }
  throw new Refusal("download_too_large");
}

export function downloadFailure(
  error: unknown,
  fallback = "download_failed",
): Refusal {
  if (error instanceof Refusal) return error;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const code = /^(?:Error:\s*)?([a-z_]{1,64})(?::|$)/.exec(message)?.[1];
  const known = [
    "download_incomplete",
    "download_too_large",
    "download_timeout",
    "download_timeout_invalid",
    "download_route_conflict",
    "download_response_failed",
    "download_cancelled",
    "download_interrupted",
    "download_busy",
    "download_stale",
    "client_disconnected",
    "task_stopped",
    "browser_cancelled",
    "operator_paused",
    "app_stopped_by_user",
    "site_blocked_by_user",
    "browser_policy_unavailable",
  ];
  return new Refusal(code && known.includes(code) ? code : fallback);
}
