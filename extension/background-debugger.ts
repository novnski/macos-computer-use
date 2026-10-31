import { forgetTab, refreshBadge } from "./activity";
import type { Packet } from "./background-command";
import {
  browserActionChildAttached,
  forgetRustBrowser,
  rustBrowserEvent,
} from "./rust-browser";
import { forgetSurface, recordEvent } from "./surfaces";
import { cancelTabDownload, downloadEvent } from "./transfers";
export function installBrowserDebugger(context: {
  attached: Map<number, Set<string>>;
  nested: Map<string, number>;
  clients: Set<string>;
  scopes: Map<string, Set<number>>;
  tasks: Map<string, string>;
  stoppedTasks: Set<string>;
  targetInfo: Map<number, Record<string, unknown>>;
  emit: (client: string, packet: Packet) => void;
  target: (tab: chrome.tabs.Tab) => Record<string, unknown>;
  eligible: (tab: chrome.tabs.Tab) => boolean;
  attach: (tab: chrome.tabs.Tab, client: string) => Promise<string>;
  trackTab: <T>(tab: number, start: () => Promise<T>) => Promise<T>;
}) {
  const {
    attached,
    nested,
    clients,
    scopes,
    tasks,
    stoppedTasks,
    targetInfo,
    emit,
    target,
    eligible,
    attach,
    trackTab,
  } = context;
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (source.tabId === undefined) return;
    rustBrowserEvent(
      source.tabId,
      method,
      (params ?? {}) as Record<string, unknown>,
      source.sessionId,
    );
    if (
      downloadEvent(source, method, (params ?? {}) as Record<string, unknown>)
    )
      return;
    recordEvent(
      source.tabId,
      method,
      params as Record<string, unknown>,
      source.sessionId,
    );
    if (
      method === "Target.attachedToTarget" &&
      params &&
      typeof (params as { sessionId?: string }).sessionId === "string"
    ) {
      const sessionId = (params as { sessionId: string }).sessionId;
      nested.set(sessionId, source.tabId);
      const child = { tabId: source.tabId, sessionId };
      const candidates = new Set([
        ...(attached.get(source.tabId) ?? []),
        ...[...scopes]
          .filter(([, ids]) => ids.has(source.tabId as number))
          .map(([client]) => client),
      ]);
      if (
        ![...candidates].some(
          (client) =>
            tasks.has(client) && !stoppedTasks.has(tasks.get(client) ?? ""),
        )
      )
        return;
      void trackTab(source.tabId, async () => {
        await chrome.debugger
          .sendCommand(child, "Runtime.enable")
          .catch(() => {});
        await chrome.debugger.sendCommand(child, "Page.enable").catch(() => {});
        await browserActionChildAttached(source.tabId as number, sessionId);
        await chrome.debugger
          .sendCommand(child, "Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
          })
          .catch(() => {});
      }).catch(() => {});
    }
    if (
      method === "Target.detachedFromTarget" &&
      typeof (params as { sessionId?: unknown } | undefined)?.sessionId ===
        "string"
    )
      nested.delete((params as { sessionId: string }).sessionId);
    for (const clientId of attached.get(source.tabId) ?? [])
      emit(clientId, {
        method,
        params: params as Record<string, unknown>,
        sessionId: source.sessionId ?? `tab-${source.tabId}`,
      });
  });
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined) return;
    void trackTab(source.tabId, () =>
      forgetRustBrowser(source.tabId as number),
    ).catch(() => {});
    void cancelTabDownload(source.tabId);
    for (const clientId of attached.get(source.tabId) ?? [])
      emit(clientId, {
        method: "Target.detachedFromTarget",
        params: {
          sessionId: `tab-${source.tabId}`,
          targetId:
            targetInfo.get(source.tabId)?.targetId ?? String(source.tabId),
          reason,
        },
      });
    attached.delete(source.tabId);
    forgetSurface(source.tabId);
  });
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (!eligible(tab)) return;
    if (change.status === "complete") void refreshBadge(id);
    for (const clientId of clients) {
      if (!scopes.get(clientId)?.has(id)) continue;
      emit(clientId, {
        method: "Target.targetInfoChanged",
        params: { targetInfo: target(tab) },
      });
      if (!attached.get(id)?.has(clientId))
        void attach(tab, clientId).catch(() => {});
    }
  });
  chrome.tabs.onRemoved.addListener((id) => {
    void trackTab(id, () => forgetRustBrowser(id)).catch(() => {});
    void cancelTabDownload(id);
    forgetSurface(id);
    forgetTab(id);
    for (const clientId of clients)
      if (scopes.get(clientId)?.has(id)) {
        // tabs.onRemoved can arrive before debugger.onDetach. Playwright closes its Page
        // from this event, and it needs the protocol target ID rather than Chrome's tab ID.
        emit(clientId, {
          method: "Target.detachedFromTarget",
          params: {
            sessionId: `tab-${id}`,
            targetId: targetInfo.get(id)?.targetId ?? String(id),
          },
        });
        emit(clientId, {
          method: "Target.targetDestroyed",
          params: { targetId: targetInfo.get(id)?.targetId ?? String(id) },
        });
      }
    attached.delete(id);
    targetInfo.delete(id);
  });
}
