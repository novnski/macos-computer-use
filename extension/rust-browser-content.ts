import { withBrowserFetchPolicy } from "./rust-browser-events";
import { Refusal } from "./rust-browser-policy";
import {
  chunkBase64,
  collectBrowserStream,
  stashBrowserBytes,
} from "./rust-browser-streams";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";

// Executes in the page's isolated world. Never re-fetch a response after collection starts.
async function resourceBody(url: string, maxBytes: number) {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 30000);
  const response = await fetch(url, {
    signal: abort.signal,
    credentials: "include",
    redirect: "error",
  });
  if (!response.ok) throw new Error("resource_fetch_failed");
  if (Number(response.headers.get("content-length")) > maxBytes)
    throw new Error("resource_too_large");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("resource_body_missing");
  const chunks: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > maxBytes) throw new Error("resource_too_large");
      for (let at = 0; at < part.value.length; at += 256 * 1024) {
        const data = part.value.subarray(at, at + 256 * 1024);
        let text = "";
        for (let i = 0; i < data.length; i += 8192)
          text += String.fromCharCode(...data.subarray(i, i + 8192));
        chunks.push(btoa(text));
      }
    }
  } finally {
    clearTimeout(timeout);
    await reader.cancel().catch(() => {});
  }
  return {
    chunks,
    bytes,
    mimeType:
      response.headers.get("content-type") ?? "application/octet-stream",
  };
}
export async function contentOperation(
  operation: string,
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  check: () => Promise<unknown>,
  checkUrl: (url: string) => void,
  markDispatched: () => void,
  resolveMedia?: () => Promise<Reply>,
): Promise<Reply> {
  const tree = await send("Page.getFrameTree");
  const frame = (tree.frameTree as { frame: { id: string; url: string } })
    .frame;
  let frameId = frame.id;
  let resourceSend = send;
  let resourceSession: string | undefined;
  const debuggee = () => ({
    tabId,
    ...(resourceSession ? { sessionId: resourceSession } : {}),
  });
  let contextId: unknown;
  const evaluate = async (expression: string) => {
    if (contextId === undefined) {
      const created = await resourceSend("Page.createIsolatedWorld", {
        frameId,
        worldName: "macos-computer-use-rust-services-v1",
        grantUniveralAccess: false,
      });
      contextId = created.executionContextId;
    }
    const reply = await resourceSend("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
      timeout: 30000,
    });
    if (reply.exceptionDetails) throw new Error("content_export_failed");
    return (reply.result as { value: Record<string, unknown> }).value;
  };
  let url: string, filename: string;
  if (operation === "download_media") {
    if (!resolveMedia) throw new Refusal("media_source_unavailable");
    const reply = await resolveMedia();
    if (!reply.ok) return reply;
    const scoped = reply as Reply & {
      resourceSend?: Send;
      resourceSession?: string;
    };
    if (typeof scoped.resourceSend === "function")
      resourceSend = scoped.resourceSend;
    if (typeof scoped.resourceSession === "string")
      resourceSession = scoped.resourceSession;
    if (typeof reply.data?.url !== "string")
      throw new Refusal("media_source_unavailable");
    url = reply.data.url;
    if (typeof reply.data.frameId === "string") frameId = reply.data.frameId;
    filename =
      typeof reply.data.filename === "string" ? reply.data.filename : "media";
  } else {
    const page = new URL(frame.url);
    if (params.kind === "youtube") {
      if (
        page.protocol !== "https:" ||
        !["youtube.com", "www.youtube.com"].includes(page.hostname) ||
        page.pathname !== "/watch"
      )
        throw new Refusal("expected_youtube_watch_page");
      const result = await evaluate(
        "(()=>{const text=Array.from(document.querySelectorAll('ytd-transcript-segment-renderer')).map(e=>e.textContent??'').join('\\n');if(!text)throw new Error('transcript_not_loaded');if(text.length>8*1024*1024)throw new Error('resource_too_large');return {text};})()",
      );
      const text = String(result.text ?? "");
      const chunks = chunkBase64(text, false),
        bytes = new TextEncoder().encode(text).length;
      const stream = stashBrowserBytes(tabId, context, chunks, bytes);
      return {
        ok: true,
        data: {
          stream,
          bytes,
          filename: "transcript.txt",
          url: page.origin + page.pathname,
        },
      };
    }
    const match = page.pathname.match(
      /^\/(document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)\//,
    );
    const formats: Record<string, string[]> = {
      document: ["pdf", "md", "docx"],
      spreadsheets: ["pdf", "xlsx", "csv"],
      presentation: ["pdf", "pptx"],
    };
    if (
      params.kind !== "gsuite" ||
      page.protocol !== "https:" ||
      page.hostname !== "docs.google.com" ||
      !match ||
      !formats[match[1]].includes(String(params.type))
    )
      throw new Refusal("invalid_content_export");
    url = `https://docs.google.com/${match[1]}/d/${match[2]}/export${match[1] === "presentation" ? `/${params.type}` : `?format=${params.type}`}`;
    filename = `export.${params.type}`;
  }
  const parsed = new URL(url);
  if (!["http:", "https:", "blob:", "data:"].includes(parsed.protocol))
    throw new Refusal("invalid_browser_url");
  if (["http:", "https:"].includes(parsed.protocol)) checkUrl(url);
  else if (parsed.protocol === "blob:") checkUrl(`${parsed.origin}/`);
  await check();
  let chunks: string[] | undefined,
    bytes = 0;
  // Already loaded media uses the exact browser resource, preserving cookies and one-fetch semantics.
  try {
    const result = await resourceSend("Page.getResourceContent", {
      frameId,
      url,
    });
    if (typeof result.content === "string") {
      chunks = chunkBase64(result.content, result.base64Encoded === true);
      bytes = chunks.reduce((sum, c) => sum + atob(c).length, 0);
    }
  } catch {}
  if (!chunks) {
    const collected = await withBrowserFetchPolicy(
      tabId,
      context,
      resourceSend,
      checkUrl,
      async () => {
        markDispatched();
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          const loaded = await resourceSend("Network.loadNetworkResource", {
            frameId,
            url,
            options: { disableCache: false, includeCredentials: true },
          });
          const resource = loaded.resource as {
            success?: boolean;
            httpStatusCode?: number;
            stream?: string;
            headers?: Record<string, string>;
          };
          if (
            !resource?.success ||
            typeof resource.stream !== "string" ||
            (resource.httpStatusCode ?? 200) >= 400
          ) {
            if (typeof resource?.stream === "string")
              await chrome.debugger
                .sendCommand(debuggee(), "IO.close", {
                  handle: resource.stream,
                })
                .catch(() => {});
            throw new Error("resource_fetch_failed");
          }
          const result = await collectBrowserStream(
            (method, p) =>
              method === "IO.close"
                ? (chrome.debugger.sendCommand(
                    debuggee(),
                    method,
                    p,
                  ) as Promise<Record<string, unknown>>)
                : resourceSend(method, p),
            resource.stream,
            64 * 1024 * 1024,
            context.active,
          );
          if (result.truncated) throw new Error("resource_too_large");
          const expected = Object.entries(resource.headers ?? {}).find(
            ([key]) => key.toLowerCase() === "content-length",
          )?.[1];
          const encoding = Object.entries(resource.headers ?? {}).find(
            ([key]) => key.toLowerCase() === "content-encoding",
          )?.[1];
          if (
            expected !== undefined &&
            (!encoding || encoding === "identity") &&
            Number(expected) !== result.bytes
          )
            throw new Error("resource_incomplete");
          return result;
        }
        const result = await evaluate(
          `(${resourceBody.toString()})(${JSON.stringify(url)},${64 * 1024 * 1024})`,
        );
        if (
          !Array.isArray(result.chunks) ||
          !result.chunks.every((c) => typeof c === "string") ||
          typeof result.bytes !== "number"
        )
          throw new Error("resource_body_invalid");
        return { chunks: result.chunks as string[], bytes: result.bytes };
      },
      resourceSession,
    );
    chunks = collected.chunks;
    bytes = collected.bytes;
  }
  context.active();
  await check();
  if (bytes > 64 * 1024 * 1024) throw new Refusal("resource_too_large");
  const stream = stashBrowserBytes(tabId, context, chunks, bytes);
  return { ok: true, data: { stream, bytes, filename, url } };
}
