import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Send } from "./rust-browser-types";

type Owner = Pick<BrowserContext, "client" | "task" | "active">;
type Stored = {
  client: string;
  task: string;
  tabId: number;
  chunks: string[];
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
};
const stored = new Map<string, Stored>();
export function stashBrowserBytes(
  tabId: number,
  owner: Owner,
  chunks: string[],
  bytes: number,
  retentionMs = 30000,
) {
  if (
    [...stored.values()].reduce((sum, s) => sum + s.bytes, 0) + bytes >
    256 * 1024 * 1024
  )
    throw new Refusal("browser_service_busy");
  if (stored.size >= 8) throw new Refusal("browser_service_busy");
  const id = crypto.randomUUID();
  const entry: Stored = {
    client: owner.client,
    task: owner.task,
    tabId,
    chunks,
    bytes,
    timer: setTimeout(() => stored.delete(id), retentionMs),
  };
  stored.set(id, entry);
  return id;
}
export function readBrowserBytes(tabId: number, owner: Owner, id: unknown) {
  if (typeof id !== "string") throw new Refusal("invalid_input");
  const entry = stored.get(id);
  if (
    !entry ||
    entry.client !== owner.client ||
    entry.task !== owner.task ||
    entry.tabId !== tabId
  )
    throw new Refusal("browser_scope_denied");
  owner.active();
  clearTimeout(entry.timer);
  const data = entry.chunks.shift() ?? "";
  const eof = entry.chunks.length === 0;
  if (eof) stored.delete(id);
  else entry.timer = setTimeout(() => stored.delete(id), 30000);
  return { data, eof, bytes: entry.bytes, base64Encoded: true };
}
export function discardBrowserBytes(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [id, entry] of stored)
    if (
      (filter.client === undefined || entry.client === filter.client) &&
      (filter.task === undefined || entry.task === filter.task) &&
      (filter.tabId === undefined || entry.tabId === filter.tabId)
    ) {
      clearTimeout(entry.timer);
      stored.delete(id);
    }
}
export const binaryBase64 = (bytes: Uint8Array) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192)
    text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return btoa(text);
};
export function chunkBase64(data: string, base64: boolean): string[] {
  const bytes = base64
    ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(data);
  const chunks = [];
  for (let at = 0; at < bytes.length; at += 256 * 1024)
    chunks.push(binaryBase64(bytes.subarray(at, at + 256 * 1024)));
  return chunks;
}
export async function collectBrowserStream(
  send: Send,
  handle: string,
  maxBytes: number,
  active: () => void,
) {
  const chunks: string[] = [];
  let bytes = 0,
    truncated = false;
  try {
    for (let i = 0; i < 4096; i++) {
      active();
      const part = await send("IO.read", { handle, size: 256 * 1024 });
      if (typeof part.data !== "string")
        throw new Error("invalid stream chunk");
      const parts = chunkBase64(part.data, part.base64Encoded === true);
      for (const data of parts) {
        const size = atob(data).length;
        if (bytes + size > maxBytes) {
          const left = maxBytes - bytes;
          if (left) chunks.push(btoa(atob(data).slice(0, left)));
          bytes = maxBytes;
          truncated = true;
          break;
        }
        chunks.push(data);
        bytes += size;
      }
      if (part.eof || truncated) return { chunks, bytes, truncated };
    }
    throw new Error("stream chunk limit");
  } finally {
    await send("IO.close", { handle }).catch(() => {});
  }
}
export async function* browserLines(
  chunks: string[],
  diagnostics = { oversizedLines: 0 },
) {
  let pending = "";
  const decoder = new TextDecoder();
  for (const chunk of chunks) {
    const bytes = Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0));
    pending += decoder.decode(bytes, { stream: true });
    let at = pending.indexOf("\n");
    while (at >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      yield line;
      at = pending.indexOf("\n");
    }
    if (pending.length > 2 * 1024 * 1024) {
      pending = "";
      diagnostics.oversizedLines++;
    }
  }
  pending += decoder.decode();
  if (pending) yield pending;
}
