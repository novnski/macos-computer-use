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
  dropNativeChunks,
  type NativePacket,
  receiveNativePacket,
} from "./native-transport";
import {
  assertTabAllowed,
  assertUrlAllowed,
  setBlockedSites,
  trackTabs,
} from "./site-policy";
import {
  applyViewport,
  forgetSurface,
  recordEvent,
  runtimeContexts,
  surfaceCommand,
} from "./surfaces";
import {
  armDownload,
  cancelClientDownloads,
  cancelDownload,
  cancelTabDownload,
  cancelTaskDownloads,
  downloadEvent,
  readDownload,
  routingCommand,
} from "./transfers";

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
const stoppedTasks = new Set<string>();
type HeldInput = {
  debuggee: chrome.debugger.Debuggee & { sessionId?: string };
  method: string;
  params: Record<string, unknown>;
};
const heldInputs = new Map<string, Map<string, HeldInput>>();

function assertClientActive(clientId: string) {
  const taskId = tasks.get(clientId);
  if (!taskId)
    throw new Error("client_disconnected: Browser client is no longer active");
  if (stoppedTasks.has(taskId))
    throw new Error(
      "app_stopped_by_user: The user stopped this browser task; no command was sent.",
    );
}

async function sendTrackedCommand(
  clientId: string,
  debuggee: HeldInput["debuggee"],
  method: string,
  params: Record<string, unknown>,
) {
  assertClientActive(clientId);
  const releasing = params.type === "keyUp" || params.type === "mouseReleased";
  if (!releasing) rememberInput(clientId, debuggee, method, params);
  const result = await routingCommand(debuggee, clientId, method, () =>
    chrome.debugger.sendCommand(debuggee, method, params),
  );
  if (releasing) rememberInput(clientId, debuggee, method, params);
  return result;
}

async function releaseHeldInput(clientId: string) {
  const held = heldInputs.get(clientId);
  heldInputs.delete(clientId);
  if (!held) return;
  for (const entry of [...held.values()].reverse()) {
    if (entry.method === "Input.dispatchMouseEvent")
      await chrome.debugger
        .sendCommand(entry.debuggee, "Input.cancelDragging")
        .catch(() => {});
    await chrome.debugger
      .sendCommand(entry.debuggee, entry.method, entry.params)
      .catch(() => {});
  }
}

function rememberInput(
  clientId: string,
  debuggee: HeldInput["debuggee"],
  method: string | undefined,
  params: Record<string, unknown>,
) {
  if (
    method !== "Input.dispatchKeyEvent" &&
    method !== "Input.dispatchMouseEvent"
  )
    return;
  const held = heldInputs.get(clientId) ?? new Map<string, HeldInput>();
  heldInputs.set(clientId, held);
  const prefix = `${debuggee.tabId}:${debuggee.sessionId ?? ""}:`;
  if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
    for (const [key, input] of held)
      if (key.startsWith(`${prefix}mouse:`))
        Object.assign(input.params, { x: params.x, y: params.y });
    return;
  }
  const keyboard = method === "Input.dispatchKeyEvent";
  const key =
    prefix +
    (keyboard
      ? `key:${params.code ?? params.key ?? params.windowsVirtualKeyCode}`
      : `mouse:${params.button}`);
  if (params.type === "keyUp" || params.type === "mouseReleased") {
    held.delete(key);
    return;
  }
  if (!["rawKeyDown", "keyDown", "mousePressed"].includes(String(params.type)))
    return;
  held.set(key, {
    debuggee,
    method,
    params: keyboard
      ? {
          ...params,
          type: "keyUp",
          modifiers: 0,
          text: undefined,
          unmodifiedText: undefined,
          autoRepeat: false,
        }
      : { ...params, type: "mouseReleased", buttons: 0, modifiers: 0 },
  });
}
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
async function command(clientId: string, message: Packet): Promise<unknown> {
  if (!tasks.has(clientId))
    throw new Error(
      "client_disconnected: This browser client is no longer active",
    );
  const taskId = tasks.get(clientId);
  if (
    taskId &&
    stoppedTasks.has(taskId) &&
    ![
      "MacOSComputerUse.endTask",
      "MacOSComputerUse.listTabs",
      "MacOSComputerUse.downloadCancel",
      "Browser.close",
    ].includes(message.method ?? "")
  )
    throw new Error(
      "app_stopped_by_user: The user stopped this browser task; no command was sent.",
    );
  const params = message.params ?? {};
  if (message.sessionId) {
    const top = message.sessionId.startsWith("tab-");
    const tabId = top
      ? Number(message.sessionId.slice(4))
      : nested.get(message.sessionId);
    if (tabId === undefined || !attached.get(tabId)?.has(clientId))
      throw new Error("Unknown or detached tab session");
    await assertTabAllowed(tabId);
    if (message.method === "Page.navigate") assertUrlAllowed(params.url);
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
    if (taskId && stoppedTasks.has(taskId))
      throw new Error("app_stopped_by_user: Input canceled before dispatch");
    // Chrome exposes one debugger session per tab. Enabling Runtime for a second client
    // does not emit the existing contexts again, so replay its current context inventory.
    const replay =
      top && message.method === "Runtime.enable" ? runtimeContexts(tabId) : [];
    const result = await sendTrackedCommand(
      clientId,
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
        revision: "macos-computer-use",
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
    case "Target.attachToTarget": {
      const tab = await chrome.tabs.get(
        resolveTarget(clientId, params.targetId),
      );
      if (tab.id !== undefined) await assertTabAllowed(tab.id);
      return { sessionId: await attach(tab, clientId) };
    }
    case "Target.createTarget": {
      assertUrlAllowed(params.url);
      const tab = await chrome.tabs.create({
        url: typeof params.url === "string" ? params.url : "about:blank",
        active: false,
      });
      try {
        assertClientActive(clientId);
        if (tab.id !== undefined) scopes.get(clientId)?.add(tab.id);
        await attach(tab, clientId);
      } catch (error) {
        if (tab.id !== undefined)
          await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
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
        await releaseDebugger(id);
      }
      return {};
    }
    case "Browser.close":
      await detachClient(clientId);
      return {};
    case "MacOSComputerUse.listTabs":
      return { tabs: await chrome.tabs.query({}) };
    case "MacOSComputerUse.command": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      await assertTabAllowed(tabId);
      if (params.method === "Page.navigate")
        assertUrlAllowed((params.params as { url?: unknown } | undefined)?.url);
      await leaseTab(tabId, tasks.get(clientId) ?? clientId);
      if (taskId && stoppedTasks.has(taskId))
        throw new Error(
          "app_stopped_by_user: Command canceled before dispatch",
        );
      return sendTrackedCommand(
        clientId,
        { tabId },
        String(params.method),
        (params.params ?? {}) as Record<string, unknown>,
      );
    }
    case "MacOSComputerUse.endTask":
      if (taskId) await cancelTaskDownloads(taskId);
      await endTask(tasks.get(clientId) ?? clientId);
      if (taskId) stoppedTasks.delete(taskId);
      return {};
    case "MacOSComputerUse.downloadArm": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      return armDownload(
        tabId,
        clientId,
        tasks.get(clientId) ?? clientId,
        Number(params.timeoutMs ?? 30000),
        (method, data) => emit(clientId, { method, params: data }),
        async () => {
          await attach(await chrome.tabs.get(tabId), clientId);
          assertClientActive(clientId);
        },
      );
    }
    case "MacOSComputerUse.downloadRead": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      return readDownload(tabId, clientId, String(params.id));
    }
    case "MacOSComputerUse.downloadCancel": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      await cancelDownload(tabId, clientId);
      return {};
    }
    case "MacOSComputerUse.markTab": {
      const tabId = Number(params.tabId);
      if (!scopes.get(clientId)?.has(tabId))
        throw new Error("Tab outside selected scope");
      if (params.mode !== "deliverable" && params.mode !== "handoff")
        throw new Error("Unknown mark mode");
      await markTab(tabId, params.mode);
      return {};
    }
    case "MacOSComputerUse.openTab": {
      assertUrlAllowed(params.url);
      const tab = await chrome.tabs.create({
        url: typeof params.url === "string" ? params.url : "about:blank",
        active: params.visible === true,
      });
      try {
        assertClientActive(clientId);
      } catch (error) {
        if (tab.id !== undefined)
          await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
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
      // 3: enforces the user's blocked websites (site-policy.ts).
      protocolVersion: 3,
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
