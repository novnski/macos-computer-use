// Trusted lifecycle metadata for private native upload files; page code never receives host paths.
import { rustDocumentRuntime } from "./rust-browser-dom";
import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";

type Upload = {
  id: string;
  tabId: number;
  client: string;
  task: string;
  frame: string;
  loader: string;
  session?: string;
  emit?: (method: string, params: Record<string, unknown>) => void;
};
const uploads = new Map<string, Upload>();
function revoke(upload: Upload) {
  uploads.delete(upload.id);
  upload.emit?.("Target.mcuUploadDiscarded", { ids: [upload.id] });
}
export function disposeBrowserUploads(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const upload of uploads.values())
    if (
      (filter.client === undefined || filter.client === upload.client) &&
      (filter.task === undefined || filter.task === upload.task) &&
      (filter.tabId === undefined || filter.tabId === upload.tabId)
    )
      revoke(upload);
}
export function browserUploadEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  session?: string,
) {
  const frame = params.frame as
    | { id?: string; parentId?: string; loaderId?: string }
    | undefined;
  for (const upload of uploads.values()) {
    if (upload.tabId !== tabId) continue;
    const rootNavigation =
      method === "Page.frameNavigated" &&
      frame &&
      !frame.parentId &&
      session === undefined;
    const ownNavigation =
      method === "Page.frameNavigated" &&
      frame?.id === upload.frame &&
      session === upload.session &&
      frame?.loaderId !== upload.loader;
    const detached =
      method === "Page.frameDetached" &&
      params.frameId === upload.frame &&
      session === upload.session;
    const cleared =
      method === "Runtime.executionContextsCleared" &&
      session === upload.session;
    if (rootNavigation || ownNavigation || detached || cleared) revoke(upload);
  }
}
export async function stageBrowserUpload(
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  checkUrl: (url: string) => void,
): Promise<Reply> {
  if (typeof params.id !== "string" || !/^[a-f0-9-]{36}$/.test(params.id))
    throw new Refusal("invalid_input");
  if (uploads.has(params.id)) throw new Refusal("browser_scope_denied");
  if (uploads.size >= 512) throw new Refusal("browser_service_busy");
  const runtime = await rustDocumentRuntime(
    params,
    tabId,
    context,
    send,
    checkUrl,
    [],
  );
  context.active();
  const emitting = context as BrowserContext & {
    emit?: (method: string, params: Record<string, unknown>) => void;
  };
  if (!emitting.emit) throw new Refusal("extension_update_required");
  uploads.set(params.id, {
    id: params.id,
    tabId,
    client: context.client,
    task: context.task,
    frame: runtime.frame.id,
    loader: runtime.frame.loaderId,
    session: runtime.world.session,
    emit: emitting.emit,
  });
  return {
    ok: true,
    data: {
      authorized: true,
      frameId: runtime.frame.id,
      loaderId: runtime.frame.loaderId,
    },
  };
}
