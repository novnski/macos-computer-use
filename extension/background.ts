import {
  endTask,
  forgetTab,
  leaseTab,
  refreshBadge,
  settleFeedback,
} from "./activity";
import { createCommandHandler, type Packet } from "./background-command";
import { createInputTracker } from "./background-input";
import {
  dropNativeChunks,
  type NativePacket,
  receiveNativePacket,
} from "./native-transport";
import {
  browserActionChildAttached,
  disposeRustBrowser,
  forgetRustBrowser,
  rustBrowserEvent,
  setRustBrowserPolicy,
  setRustBrowserReady,
} from "./rust-browser";
import { setBlockedSites, trackTabs } from "./site-policy";
import { applyViewport, forgetSurface, recordEvent } from "./surfaces";
import {
  cancelClientDownloads,
  cancelTabDownload,
  downloadEvent,
} from "./transfers";

let port: chrome.runtime.Port | undefined;
let connecting = false;
let retryDelay = 2000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const attached = new Map<number, Set<string>>();
const nested = new Map<string, number>();
const clients = new Set<string>();
const scopes = new Map<string, Set<number>>();
const tasks = new Map<string, string>();
const stoppedTasks = new Set<string>();
function assertClientActive(clientId: string) {
  const taskId = tasks.get(clientId);
  if (!taskId)
    throw new Error("client_disconnected: Browser client is no longer active");
  if (stoppedTasks.has(taskId))
    throw new Error(
      "app_stopped_by_user: The user stopped this browser task; no command was sent.",
    );
}

const { sendTrackedCommand, releaseHeldInput } =
  createInputTracker(assertClientActive);
const targetInfo = new Map<number, Record<string, unknown>>();
const deliveredContexts = new Map<string, Map<number, string>>();
let instanceId = "";

function emit(clientId: string, message: Packet) {
  const contextKey = `${clientId}:${message.sessionId ?? ""}`;
  if (message.method === "Runtime.executionContextsCleared")
    deliveredContexts.delete(contextKey);
  if (message.method === "Runtime.executionContextDestroyed")
    deliveredContexts
      .get(contextKey)
      ?.delete(Number(message.params?.executionContextId));
  if (message.method === "Runtime.executionContextCreated") {
    const context = message.params?.context as {
      id: number;
      uniqueId?: string;
      auxData?: unknown;
    };
    const seen = deliveredContexts.get(contextKey) ?? new Map<number, string>();
    const identity = context.uniqueId ?? JSON.stringify(context);
    if (seen.get(context.id) === identity) return;
    seen.set(context.id, identity);
    deliveredContexts.set(contextKey, seen);
  }
  port?.postMessage({ type: "cdp", clientId, message });
}
function target(tab: chrome.tabs.Tab) {
  return {
    targetId: String(tab.id),
    type: "page",
    title: tab.title ?? "",
    url: tab.url ?? "",
    attached: true,
    canAccessOpener: false,
    browserContextId: "desktop-default",
    ...(tab.id === undefined ? {} : targetInfo.get(tab.id)),
  };
}
function resolveTarget(clientId: string, value: unknown): number {
  const id =
    [...targetInfo].find(([, info]) => info.targetId === value)?.[0] ??
    Number(value);
  if (!Number.isInteger(id) || !scopes.get(clientId)?.has(id))
    throw new Error("Target is outside the selected tab scope");
  return id;
}
function eligible(tab: chrome.tabs.Tab): boolean {
  return (
    tab.id !== undefined && /^(https?:|file:|about:blank)/.test(tab.url ?? "")
  );
}
const attaching = new Map<number, Promise<Set<string>>>();
const detaching = new Map<number, Promise<void>>();
/**
 * Detaches the tab's debugger after `before` (held-input release, page cleanup), bounded to 5 s.
 * The tab has already left `attached`, but Chrome keeps the session until this resolves: an
 * attach in that window would fail with "Another debugger is already attached", so attach waits.
 */
function releaseDebugger(tabId: number, before?: () => Promise<unknown>) {
  forgetRustBrowser(tabId);
  const previous = detaching.get(tabId);
  const done: Promise<void> = (async () => {
    await previous;
    if (before)
      await Promise.race([
        before().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  })().finally(() => {
    if (detaching.get(tabId) === done) detaching.delete(tabId);
  });
  detaching.set(tabId, done);
  return done;
}
async function attach(tab: chrome.tabs.Tab, clientId: string) {
  assertClientActive(clientId);
  if (tab.id === undefined) throw new Error("Tab has no ID");
  if (!scopes.get(clientId)?.has(tab.id))
    throw new Error("Tab is outside this connection's selected scope");
  let owners = attached.get(tab.id);
  if (!owners) {
    const tabId = tab.id;
    // Concurrent first attaches share one debugger session.
    let pending = attaching.get(tabId);
    if (!pending) {
      pending = (async () => {
        while (detaching.has(tabId)) await detaching.get(tabId);
        await chrome.debugger.attach({ tabId }, "1.3");
        try {
          // connectOverCDP(noDefaults) skips this override. Real background Chrome tabs
          // need it for focus and animation-frame-based actionability checks to progress.
          await chrome.debugger.sendCommand(
            { tabId },
            "Emulation.setFocusEmulationEnabled",
            { enabled: true },
          );
        } catch (error) {
          await chrome.debugger.detach({ tabId }).catch(() => {});
          throw error;
        }
        await chrome.debugger.sendCommand({ tabId }, "Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        });
        const created = new Set<string>();
        attached.set(tabId, created);
        const info = (await chrome.debugger.sendCommand(
          { tabId },
          "Target.getTargetInfo",
        )) as { targetInfo: Record<string, unknown> };
        targetInfo.set(tabId, info.targetInfo);
        return created;
      })().finally(() => attaching.delete(tabId));
      attaching.set(tabId, pending);
    }
    owners = await pending;
  }
  try {
    assertClientActive(clientId);
  } catch (error) {
    if (!owners.size) {
      attached.delete(tab.id);
      await releaseDebugger(tab.id);
    }
    throw error;
  }
  if (!owners.has(clientId)) {
    owners.add(clientId);
    await leaseTab(tab.id, tasks.get(clientId) ?? clientId);
    assertClientActive(clientId);
    await applyViewport(tab.id, tasks.get(clientId) ?? clientId);
    assertClientActive(clientId);
    emit(clientId, {
      method: "Target.attachedToTarget",
      params: {
        sessionId: `tab-${tab.id}`,
        targetInfo: target(tab),
        waitingForDebugger: false,
      },
    });
  }
  return `tab-${tab.id}`;
}
async function detachClient(clientId: string) {
  dropNativeChunks(clientId);
  const taskId = tasks.get(clientId);
  tasks.delete(clientId);
  await disposeRustBrowser({ client: clientId });
  await cancelClientDownloads(clientId);
  await releaseHeldInput(clientId);
  for (const key of deliveredContexts.keys())
    if (key.startsWith(`${clientId}:`)) deliveredContexts.delete(key);
  clients.delete(clientId);
  scopes.delete(clientId);
  if (taskId)
    setTimeout(() => {
      if (![...tasks.values()].includes(taskId)) void endTask(taskId);
    }, 30000);
  for (const [id, owners] of attached) {
    owners.delete(clientId);
    if (!owners.size) {
      attached.delete(id);
      // The task's tabs are restored later (after a reconnect grace period), but the page
      // feedback can only be removed while the debugger is still attached.
      await releaseDebugger(id, () => settleFeedback(id));
    }
  }
}
const command = createCommandHandler({
  attached,
  nested,
  clients,
  scopes,
  tasks,
  stoppedTasks,
  assertClientActive,
  sendTrackedCommand,
  emit,
  target,
  resolveTarget,
  eligible,
  attach,
  releaseDebugger,
  releaseHeldInput,
  detachClient,
  diagnostic: (message) => port?.postMessage({ type: "diagnostic", message }),
});
async function connect() {
  clearTimeout(retryTimer);
  if (port || connecting) return;
  connecting = true;
  try {
    const stored = await chrome.storage.local.get("instanceId");
    instanceId =
      typeof stored.instanceId === "string"
        ? stored.instanceId
        : crypto.randomUUID();
    await chrome.storage.local.set({ instanceId });
    await chrome.storage.session.set({
      connected: false,
      error: "Connecting to the desktop helper…",
    });
    await chrome.action.setBadgeText({ text: "…" });
    await chrome.action.setBadgeBackgroundColor({ color: "#2463eb" });
    const connection = chrome.runtime.connectNative(
      "dev.novnski.macos_computer_use",
    );
    port = connection;
    // A missing host can disconnect immediately. Install both listeners before
    // yielding or sending hello, otherwise Retry can retain a dead port forever.
    connection.onMessage.addListener((incoming: NativePacket) => {
      const packet = receiveNativePacket(incoming, (failed, message) =>
        emit(failed.clientId, {
          id: failed.messageId,
          sessionId: failed.sessionId,
          error: { code: -32000, message },
        }),
      );
      if (!packet) return;
      if (port !== connection) return;
      if (packet.type === "client_stop") {
        for (const id of packet.clientIds ?? []) {
          tasks.delete(id);
          void detachClient(id);
        }
        return;
      }
      if (packet.type === "task_end") {
        const task = packet.taskId;
        if (task) {
          const ids = [...tasks]
            .filter(([, owner]) => owner === task)
            .map(([id]) => id);
          for (const id of ids) tasks.delete(id);
          void Promise.all(ids.map((id) => detachClient(id))).then(() =>
            endTask(task),
          );
        }
        return;
      }
      if (packet.type === "rust_policy") {
        setRustBrowserPolicy(packet.rules);
        return;
      }
      if (packet.type === "operator_stop") {
        if (packet.taskIds) {
          const affected = new Set(packet.taskIds);
          for (const task of affected) stoppedTasks.add(task);
          // Drop only these clients. A tab shared with another task keeps its
          // debugger attachment, and newly started tasks are not blacklisted.
          void (async () => {
            const ids = [...tasks]
              .filter(([, task]) => affected.has(task))
              .map(([id]) => id);
            await Promise.all(ids.map((id) => detachClient(id)));
            await Promise.all([...affected].map((task) => endTask(task)));
          })();
          return;
        }
        const pausedClients = [...tasks.keys()];
        const pausedTasks = [...new Set(tasks.values())];
        // Refuse commands already awaiting preparation, before async release.
        tasks.clear();
        const released = Promise.all(pausedClients.map(releaseHeldInput)).then(
          () => Promise.all(pausedTasks.map((task) => endTask(task))),
        );
        for (const id of attached.keys())
          void releaseDebugger(id, () => released);
        attached.clear();
        return;
      }
      if (packet.type === "policy") {
        setBlockedSites(packet.blockedSites);
        return;
      }
      if (packet.type === "ready") {
        setRustBrowserReady(packet.rustPolicy);
        retryDelay = 2000;
        void chrome.storage.session.set({ connected: true, error: null });
        void chrome.action.setBadgeText({ text: "ON" });
        return;
      }
      if (packet.type === "scope") {
        scopes.set(
          packet.clientId,
          new Set(packet.tabId === undefined ? [] : [packet.tabId]),
        );
        tasks.set(packet.clientId, packet.taskId ?? packet.clientId);
        return;
      }
      if (packet.type === "disconnect") {
        void detachClient(packet.clientId);
        return;
      }
      if (packet.type !== "cdp" || !packet.message) return;
      const message = packet.message;
      void command(packet.clientId, message).then(
        (result) =>
          emit(packet.clientId, {
            id: message.id,
            sessionId: message.sessionId,
            result: result ?? {},
          }),
        (error) =>
          emit(packet.clientId, {
            id: message.id,
            sessionId: message.sessionId,
            error: { code: -32000, message: String(error) },
          }),
      );
    });
    connection.onDisconnect.addListener(() => {
      setRustBrowserReady(false);
      dropNativeChunks();
      const error = chrome.runtime.lastError?.message;
      console.warn("Native host disconnected", error);
      void chrome.storage.session.set({
        connected: false,
        error: error ?? "Desktop helper disconnected",
      });
      if (port === connection) port = undefined;
      const oldClients = [...tasks.keys()];
      const oldTasks = [...new Set(tasks.values())];
      const oldTabs = [...attached.keys()];
      tasks.clear();
      const released = Promise.all(oldClients.map(releaseHeldInput)).then(() =>
        Promise.all(oldTasks.map(endTask)),
      );
      for (const tabId of oldTabs) void releaseDebugger(tabId, () => released);
      stoppedTasks.clear();
      attached.clear();
      clients.clear();
      nested.clear();
      scopes.clear();
      void chrome.action.setBadgeText({ text: "OFF" });
      // Reconnect automatically (with backoff) after the desktop helper exits or crashes.
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => void connect(), retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60000);
    });
    connection.postMessage({
      type: "hello",
      // 4: Rust content operations require app-owned policy and an isolated DOM world.
      protocolVersion: 4,
      instanceId,
      name: "Chrome",
      userAgent: navigator.userAgent,
    });
  } finally {
    connecting = false;
  }
}
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message.type === "setup-status") {
    void chrome.storage.session.get(["connected", "error"]).then(respond);
    return true;
  }
  if (message.type === "setup-reconnect") {
    void connect().then(() => respond({ ok: true }));
    return true;
  }
});
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install")
    void chrome.tabs.create({ url: chrome.runtime.getURL("setup.html") });
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined) return;
  rustBrowserEvent(
    source.tabId,
    method,
    (params ?? {}) as Record<string, unknown>,
    source.sessionId,
  );
  if (downloadEvent(source, method, (params ?? {}) as Record<string, unknown>))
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
    void (async () => {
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
    })();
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
  forgetRustBrowser(source.tabId);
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
  forgetRustBrowser(id);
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
trackTabs();
void connect();
