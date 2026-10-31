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
      rejectReady(new Error("download_cancelled"));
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
        else rejectReady(new Error("download_failed"));
      },
      async () => {
        await check();
      },
    );
    markDispatched();
    const clicked = await run("click");
    if (!clicked.ok) return clicked;
    const info = await ready;
    await check();
    if (typeof info.url !== "string") throw new Error("invalid download URL");
    checkUrl(info.url);
    if (typeof info.id !== "string")
      throw new Error("invalid download identity");
    const chunks: string[] = [];
    let bytes = 0;
    for (let i = 0; i < 512; i++) {
      await check();
      const part = (await readDownload(tabId, context.client, info.id)) as {
        data?: string;
        base64Encoded?: boolean;
        eof?: boolean;
      };
      if (typeof part.data !== "string")
        throw new Error("invalid download chunk");
      const binary = part.base64Encoded
        ? atob(part.data)
        : new TextEncoder().encode(part.data);
      const length = binary.length;
      bytes += length;
      if (bytes > 64 * 1024 * 1024) throw new Error("download_too_large");
      let text = "";
      for (let at = 0; at < length; at += 8192)
        text +=
          typeof binary === "string"
            ? binary.slice(at, at + 8192)
            : String.fromCharCode(...binary.subarray(at, at + 8192));
      chunks.push(btoa(text));
      if (part.eof)
        return {
          ok: true,
          data: {
            filename: info.filename ?? "download",
            url: info.url ?? "",
            stream: stashBrowserBytes(tabId, context, chunks, bytes),
            bytes,
            delivery: "delivered_unverified",
          },
        };
    }
    throw new Error("download_too_large");
  } finally {
    clearInterval(watcher);
    await cancelDownload(tabId, context.client);
  }
}
