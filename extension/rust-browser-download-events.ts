import {
  allowDownloadUrl,
  collectDownloadBody,
  downloadFailure,
} from "./rust-browser-download";
import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply } from "./rust-browser-types";
import { armDownload, cancelDownload } from "./transfers";

type Wait = {
  id: string;
  tabId: number;
  client: string;
  task: string;
  ready?: Record<string, unknown>;
  error?: string;
  timer: ReturnType<typeof setTimeout>;
  collecting: boolean;
};
const waits = new Map<string, Wait>();
const owned = (
  w: Wait,
  f: { client?: string; task?: string; tabId?: number },
) =>
  (f.client === undefined || f.client === w.client) &&
  (f.task === undefined || f.task === w.task) &&
  (f.tabId === undefined || f.tabId === w.tabId);
export async function disposeDownloadWaits(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [id, w] of waits)
    if (owned(w, filter)) {
      waits.delete(id);
      clearTimeout(w.timer);
      await cancelDownload(w.tabId, w.client);
    }
}
/**
 * True while a connected client's download wait owns the tab (or the global limit is reached).
 * Checked before the tab is attached: attaching a new owner evaluates feedback in the page, and
 * Chrome holds that until the owner's download navigation finishes, so the refusal would arrive
 * only afterwards. A disconnected client's wait is being disposed and does not count.
 */
export function downloadArmBusy(
  tabId: number,
  connected: (client: string) => boolean = () => true,
) {
  return (
    waits.size >= 16 ||
    [...waits.values()].some((w) => w.tabId === tabId && connected(w.client))
  );
}
export async function downloadEventOperation(
  operation: string,
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  check: () => Promise<unknown>,
  checkUrl: (url: string) => void,
): Promise<Reply> {
  if (operation === "download_arm") {
    const timeout = Number(params.timeoutMs ?? 30000);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120000)
      throw new Refusal("invalid_input");
    // Finish what a disconnected owner's cleanup would do (e.g. after js_reset) before judging.
    const connected = context.connected ?? (() => true);
    for (const w of [...waits.values()])
      if (w.tabId === tabId && !connected(w.client))
        await disposeDownloadWaits({ client: w.client, tabId });
    if (downloadArmBusy(tabId, connected)) throw new Refusal("download_busy");
    const id = crypto.randomUUID();
    const w: Wait = {
      id,
      tabId,
      client: context.client,
      task: context.task,
      timer: setTimeout(() => {}, 0),
      collecting: false,
    };
    waits.set(id, w);
    try {
      await armDownload(
        tabId,
        context.client,
        context.task,
        timeout,
        (method, data) => {
          if (method.endsWith("downloadReady")) w.ready = data;
          else w.error = downloadFailure(data.message).code;
        },
        async () => {
          await check();
        },
        (url) => allowDownloadUrl(url, checkUrl),
      );
      clearTimeout(w.timer);
      w.timer = setTimeout(() => {
        waits.delete(id);
        void cancelDownload(tabId, context.client);
      }, timeout + 30000);
      return { ok: true, data: { id } };
    } catch (error) {
      waits.delete(id);
      clearTimeout(w.timer);
      await cancelDownload(tabId, context.client);
      throw downloadFailure(error);
    }
  }
  if (typeof params.id !== "string") throw new Refusal("invalid_input");
  const w = waits.get(params.id);
  if (!w || !owned(w, { tabId, client: context.client, task: context.task }))
    throw new Refusal("download_not_owned");
  if (operation === "download_cancel") {
    waits.delete(w.id);
    clearTimeout(w.timer);
    await cancelDownload(tabId, context.client);
    return { ok: true, data: { cancelled: true } };
  }
  if (operation !== "download_poll") throw new Refusal("unsupported_api");
  if (w.error) {
    await disposeDownloadWaits({ client: context.client, tabId });
    throw new Refusal(w.error);
  }
  if (!w.ready) return { ok: true, data: { pending: true, id: w.id } };
  if (w.collecting) throw new Refusal("download_busy");
  w.collecting = true;
  try {
    return await collectDownloadBody(w.ready, tabId, context, check, checkUrl);
  } finally {
    waits.delete(w.id);
    clearTimeout(w.timer);
    await cancelDownload(tabId, context.client);
  }
}
