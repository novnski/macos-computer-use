import {
  endTask,
  forgetTab,
  leaseTab,
  markTab,
  refreshBadge,
  settleFeedback,
  updateCursor,
} from "./activity";
import {
  applyViewport,
  forgetSurface,
  recordEvent,
  runtimeContexts,
  surfaceCommand,
} from "./surfaces";

type Packet = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { code: number; message: string };
};
let port: chrome.runtime.Port | undefined;
let connecting = false;
let retryDelay = 2000;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const attached = new Map<number, Set<string>>();
const nested = new Map<string, number>();
const clients = new Set<string>();
const scopes = new Map<string, Set<number>>();
const tasks = new Map<string, string>();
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
async function attach(tab: chrome.tabs.Tab, clientId: string) {
  if (tab.id === undefined) throw new Error("Tab has no ID");
  if (!scopes.get(clientId)?.has(tab.id))
    throw new Error("Tab is outside this connection's selected scope");
  let owners = attached.get(tab.id);
  if (!owners) {
    await chrome.debugger.attach({ tabId: tab.id }, "1.3");
    try {
      // connectOverCDP(noDefaults) skips this override. Real background Chrome tabs
      // need it for focus and animation-frame-based actionability checks to progress.
      await chrome.debugger.sendCommand(
        { tabId: tab.id },
        "Emulation.setFocusEmulationEnabled",
        { enabled: true },
      );
    } catch (error) {
      await chrome.debugger.detach({ tabId: tab.id }).catch(() => {});
      throw error;
    }
    owners = new Set();
    attached.set(tab.id, owners);
    const info = (await chrome.debugger.sendCommand(
      { tabId: tab.id },
      "Target.getTargetInfo",
    )) as { targetInfo: Record<string, unknown> };
    targetInfo.set(tab.id, info.targetInfo);
  }
  if (!owners.has(clientId)) {
    owners.add(clientId);
    await leaseTab(tab.id, tasks.get(clientId) ?? clientId);
    await applyViewport(tab.id, tasks.get(clientId) ?? clientId);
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
  for (const key of deliveredContexts.keys())
    if (key.startsWith(`${clientId}:`)) deliveredContexts.delete(key);
  const taskId = tasks.get(clientId);
  tasks.delete(clientId);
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
      await settleFeedback(id);
      await chrome.debugger.detach({ tabId: id }).catch(() => {});
    }
  }
}
async function command(clientId: string, message: Packet): Promise<unknown> {
  const params = message.params ?? {};
  if (message.sessionId) {
    const top = message.sessionId.startsWith("tab-");
    const tabId = top
      ? Number(message.sessionId.slice(4))
      : nested.get(message.sessionId);
    if (tabId === undefined || !attached.get(tabId)?.has(clientId))
      throw new Error("Unknown or detached tab session");
    const debuggee: chrome.debugger.Debuggee & { sessionId?: string } = top
      ? { tabId }
      : { tabId, sessionId: message.sessionId };
    if (message.method?.startsWith("Input.")) {
      await leaseTab(tabId, tasks.get(clientId) ?? clientId);
      if (typeof params.x === "number" && typeof params.y === "number")
        await updateCursor(
          tabId,
          params.x,
          params.y,
          params.type === "mousePressed",
        );
    }
    // Chrome exposes one debugger session per tab. Enabling Runtime for a second client
    // does not emit the existing contexts again, so replay its current context inventory.
    const replay =
      top && message.method === "Runtime.enable" ? runtimeContexts(tabId) : [];
    const result = await chrome.debugger.sendCommand(
      debuggee,
      message.method ?? "",
      params,
    );
    for (const context of replay) {
      const data = context.context as { id: number };
      // The page can navigate while a new client attaches. Never replay an expired context.
      const alive = await chrome.debugger
        .sendCommand(debuggee, "Runtime.evaluate", {
          expression: "void 0",
          contextId: data.id,
          returnByValue: true,
        })
        .then(
          () => true,
          () => false,
        );
      if (alive)
        emit(clientId, {
          method: "Runtime.executionContextCreated",
          params: context,
          sessionId: message.sessionId,
        });
    }
    return result;
  }
  switch (message.method) {
    case "Browser.getVersion":
      return {
        protocolVersion: "1.3",
        product:
          navigator.userAgent.match(/Chrome\/[^ ]+/)?.[0] ?? "Chrome/130.0.0.0",
        revision: "desktop-use-mcp",
        userAgent: navigator.userAgent,
        jsVersion: "V8",
      };
    case "Browser.getWindowForTarget": {
      const tab = await chrome.tabs.get(
        resolveTarget(clientId, params.targetId),
      );
      const win = await chrome.windows.get(tab.windowId);
      return {
        windowId: tab.windowId,
        bounds: {
          left: win.left,
          top: win.top,
          width: win.width,
          height: win.height,
          windowState: win.state,
        },
      };
    }
    case "Target.getBrowserContexts":
      return { browserContextIds: [] };
    case "Target.getTargetInfo":
      return params.targetId
        ? {
            targetInfo: target(
              await chrome.tabs.get(resolveTarget(clientId, params.targetId)),
            ),
          }
        : {};
    case "Target.getTargets":
      return {
        targetInfos: (await chrome.tabs.query({}))
          .filter(
            (tab) =>
              eligible(tab) && scopes.get(clientId)?.has(tab.id as number),
          )
          .map(target),
      };
    case "Target.setDiscoverTargets": {
      for (const tab of (await chrome.tabs.query({})).filter(
        (tab) => eligible(tab) && scopes.get(clientId)?.has(tab.id as number),
      ))
        emit(clientId, {
          method: "Target.targetCreated",
          params: { targetInfo: target(tab) },
        });
      return {};
    }
    case "Target.setAutoAttach": {
      clients.add(clientId);
      for (const tab of (await chrome.tabs.query({})).filter(
        (tab) => eligible(tab) && scopes.get(clientId)?.has(tab.id as number),
      )) {
        await attach(tab, clientId).catch((error) =>
          port?.postMessage({
            type: "diagnostic",
            message: `Cannot attach tab ${tab.id}: ${String(error)}`,
          }),
        );
      }
      return {};
    }
    case "Target.attachToTarget":
      return {
        sessionId: await attach(
          await chrome.tabs.get(resolveTarget(clientId, params.targetId)),
          clientId,
        ),
      };
    case "Target.createTarget": {
      const tab = await chrome.tabs.create({
        url: typeof params.url === "string" ? params.url : "about:blank",
        active: false,
      });
      if (tab.id !== undefined) scopes.get(clientId)?.add(tab.id);
      await attach(tab, clientId);
      return { targetId: target(tab).targetId };
    }
    case "Target.closeTarget":
      await chrome.tabs.remove(resolveTarget(clientId, params.targetId));
      return { success: true };
    case "Target.activateTarget":
      await chrome.tabs.update(resolveTarget(clientId, params.targetId), {
        active: true,
      });
      return {};
    case "Target.detachFromTarget": {
      const id = Number(String(params.sessionId).replace(/^tab-/, ""));
      attached.get(id)?.delete(clientId);
      if (attached.get(id)?.size === 0) {
        attached.delete(id);
        await chrome.debugger.detach({ tabId: id });
      }
      return {};
    }
    case "Browser.close":
      await detachClient(clientId);
      return {};
    case "DesktopUse.listTabs":
      return { tabs: await chrome.tabs.query({}) };
    case "DesktopUse.command": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      await leaseTab(tabId, tasks.get(clientId) ?? clientId);
      return chrome.debugger.sendCommand(
        { tabId },
        String(params.method),
        params.params as Record<string, unknown>,
      );
    }
    case "DesktopUse.endTask":
      await endTask(tasks.get(clientId) ?? clientId);
      return {};
    case "DesktopUse.markTab": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      if (params.mode !== "deliverable" && params.mode !== "handoff")
        throw new Error("Unknown mark mode");
      await markTab(tabId, params.mode);
      return {};
    }
    case "DesktopUse.openTab": {
      const tab = await chrome.tabs.create({
        url: typeof params.url === "string" ? params.url : "about:blank",
        active: params.visible === true,
      });
      if (tab.id !== undefined)
        await leaseTab(
          tab.id,
          tasks.get(clientId) ?? clientId,
          true,
          typeof params.sessionName === "string"
            ? params.sessionName
            : undefined,
        );
      return { tab };
    }
    default:
      return surfaceCommand(
        message.method ?? "",
        params,
        tasks.get(clientId) ?? clientId,
        scopes.get(clientId) ?? new Set(),
      );
  }
}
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
    const connection = chrome.runtime.connectNative("dev.novnski.desktop_use");
    port = connection;
    connection.postMessage({
      type: "hello",
      instanceId,
      name: "Chrome",
      userAgent: navigator.userAgent,
    });
    await chrome.storage.session.set({
      connected: false,
      error: "Connecting to the desktop helper…",
    });
    connection.onMessage.addListener(
      (packet: {
        type: string;
        clientId: string;
        message?: Packet;
        tabId?: number;
        taskId?: string;
      }) => {
        if (packet.type === "operator_stop") {
          void Promise.all(
            [...new Set(tasks.values())].map((task) => endTask(task)),
          ).finally(() => {
            for (const id of attached.keys())
              void chrome.debugger.detach({ tabId: id }).catch(() => {});
            attached.clear();
          });
          return;
        }
        if (packet.type === "ready") {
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
      },
    );
    connection.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message;
      console.warn("Native host disconnected", error);
      void chrome.storage.session.set({
        connected: false,
        error: error ?? "Desktop helper disconnected",
      });
      if (port === connection) port = undefined;
      for (const id of attached.keys())
        void chrome.debugger.detach({ tabId: id }).catch(() => {});
      for (const task of new Set(tasks.values())) void endTask(task);
      tasks.clear();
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
    await chrome.action.setBadgeText({ text: "…" });
    await chrome.action.setBadgeBackgroundColor({ color: "#2463eb" });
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
  )
    nested.set((params as { sessionId: string }).sessionId, source.tabId);
  for (const clientId of attached.get(source.tabId) ?? [])
    emit(clientId, {
      method,
      params: params as Record<string, unknown>,
      sessionId: source.sessionId ?? `tab-${source.tabId}`,
    });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined) return;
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
void connect();
