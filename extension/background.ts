import { endTask, leaseTab, settleFeedback } from "./activity";
import { createCommandHandler, type Packet } from "./background-command";
import { installBrowserDebugger } from "./background-debugger";
import { createInputTracker } from "./background-input";
import {
  type CleanupResource,
  createBrowserQuiescence,
} from "./browser-quiescence";
import {
  dropNativeChunks,
  type NativePacket,
  receiveNativePacket,
} from "./native-transport";
import {
  disposeRustBrowser,
  forgetRustBrowser,
  setRustBrowserPolicy,
  setRustBrowserReady,
} from "./rust-browser";
import { setBlockedSites, trackTabs } from "./site-policy";
import { applyViewport } from "./surfaces";
import { cancelClientDownloads } from "./transfers";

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
const endingTasks = new Set<string>();
const scopeReady = new Map<string, Promise<void>>();
const resources = new Map<
  string,
  { taskId: string; resource: CleanupResource }
>();
const clientCleanup = new Map<string, Promise<void>>();
const clientOwners = new Map<string, string>();
const clientTabs = new Map<string, Set<number>>();
const quiescence = createBrowserQuiescence({
  stop: (task) => stoppedTasks.add(task),
  clients: (task) => [
    ...new Set(
      [...tasks]
        .filter(([, owner]) => owner === task)
        .map(([client]) => client)
        .concat(
          [...clientOwners]
            .filter(([, owner]) => owner === task)
            .map(([client]) => client),
        )
        .concat(
          [...resources]
            .filter(([, value]) => value.taskId === task)
            .map(([client]) => client),
        ),
    ),
  ],
  tabs: (ids) => [
    ...new Set(
      ids.flatMap((client) => [
        ...(scopes.get(client) ?? clientTabs.get(client) ?? []),
      ]),
    ),
  ],
  cleanup: async (task, ids) => {
    await Promise.all(ids.map((client) => detachClient(client)));
    await disposeRustBrowser({ task });
    await endTask(task);
  },
  post: (packet) => port?.postMessage(packet),
});
function assertClientActive(clientId: string) {
  const taskId = tasks.get(clientId);
  if (!taskId)
    throw new Error("client_disconnected: Browser client is no longer active");
  if (endingTasks.has(taskId))
    throw new Error("task_ending: browser work is draining");
  if (stoppedTasks.has(taskId))
    throw new Error(
      "app_stopped_by_user: The user stopped this browser task; no command was sent.",
    );
}

const inputTracker = createInputTracker(assertClientActive),
  releaseHeldInput = inputTracker.releaseHeldInput;
const sendTrackedCommand: typeof inputTracker.sendTrackedCommand = (
  client,
  debuggee,
  method,
  params,
) =>
  quiescence.cdp(client, debuggee.tabId, () =>
    inputTracker.sendTrackedCommand(client, debuggee, method, params),
  );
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
 * Detaches the tab's debugger after confirmed input/service/page cleanup. The terminal
 * cleanup coordinator owns its 5 s deadline and withholds its ACK if this promise is pending.
 * The tab has already left `attached`, but Chrome keeps the session until this resolves: an
 * attach in that window would fail with "Another debugger is already attached", so attach waits.
 */
function releaseDebugger(tabId: number, before?: () => Promise<unknown>) {
  const cleanup = forgetRustBrowser(tabId);
  const previous = detaching.get(tabId);
  const done: Promise<void> = (async () => {
    await previous;
    await cleanup;
    if (before) await before();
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
  clientTabs.set(clientId, new Set(scopes.get(clientId)));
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
        await chrome.debugger.sendCommand({ tabId }, "Page.enable");
        await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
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
function detachClient(clientId: string, exclude?: string): Promise<void> {
  const prior = clientCleanup.get(clientId);
  if (prior) return prior;
  const taskId = tasks.get(clientId);
  tasks.delete(clientId);
  dropNativeChunks(clientId);
  const cleanup = (async () => {
    await quiescence.drain([clientId], [], exclude);
    await detachSettledClient(clientId, taskId);
    await quiescence.drain(
      [clientId],
      [...(clientTabs.get(clientId) ?? [])],
      exclude,
    );
  })();
  clientCleanup.set(clientId, cleanup);
  void cleanup.then(
    () => {
      if (clientCleanup.get(clientId) === cleanup) {
        clientCleanup.delete(clientId);
        clientOwners.delete(clientId);
        clientTabs.delete(clientId);
      }
    },
    () => {},
  );
  return cleanup;
}
async function quiesceTask(
  task: string,
  exclude?: string,
): Promise<() => void> {
  const ids = [...tasks]
    .filter(([, owner]) => owner === task)
    .map(([id]) => id);
  endingTasks.add(task);
  await quiescence.within(quiescence.drain(ids, [], exclude), 5000);
  return () => endingTasks.delete(task);
}
async function finishLegacyTask(task: string) {
  stoppedTasks.add(task);
  const ids = [...tasks]
    .filter(([, owner]) => owner === task)
    .map(([id]) => id);
  await quiescence.drain(ids, [
    ...new Set(ids.flatMap((id) => [...(scopes.get(id) ?? [])])),
  ]);
  await Promise.all(ids.map((id) => detachClient(id)));
  await disposeRustBrowser({ task });
  await endTask(task);
}
async function detachSettledClient(
  clientId: string,
  taskId: string | undefined,
) {
  dropNativeChunks(clientId);
  await disposeRustBrowser({ client: clientId });
  await cancelClientDownloads(clientId);
  await releaseHeldInput(clientId);
  for (const key of deliveredContexts.keys())
    if (key.startsWith(`${clientId}:`)) deliveredContexts.delete(key);
  clients.delete(clientId);
  scopes.delete(clientId);
  resources.delete(clientId);
  scopeReady.delete(clientId);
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
  trackWork: (client, work) => quiescence.track({ client }, work),
  sendTrackedCommand,
  emit,
  target,
  resolveTarget,
  eligible,
  attach,
  releaseDebugger,
  releaseHeldInput,
  detachClient,
  quiesceTask,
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
          void detachClient(id).catch(() => {});
        }
        return;
      }
      if (packet.type === "task_end") {
        const task = packet.taskId;
        if (task) {
          if (packet.cleanupId && packet.resource)
            void quiescence
              .finish({
                cleanupId: packet.cleanupId,
                taskId: task,
                resource: packet.resource,
              })
              .catch(() =>
                port?.postMessage({
                  type: "task_cleanup_failed",
                  cleanupId: packet.cleanupId,
                  taskId: task,
                  resource: packet.resource,
                  code: "cleanup_storage_failed",
                }),
              );
          else void finishLegacyTask(task).catch(() => {});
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
        const pausedTasks = [...new Set(tasks.values())];
        for (const task of pausedTasks) stoppedTasks.add(task);
        void Promise.all(
          pausedTasks.map((task) => finishLegacyTask(task)),
        ).catch(() => {});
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
        const task = packet.taskId ?? packet.clientId;
        if (quiescence.taskComplete(task)) stoppedTasks.delete(task);
        tasks.set(packet.clientId, task);
        clientOwners.set(packet.clientId, task);
        clientTabs.set(packet.clientId, new Set(scopes.get(packet.clientId)));
        if (packet.resource) {
          resources.set(packet.clientId, {
            taskId: task,
            resource: packet.resource,
          });
          const ready = quiescence.register(task, packet.resource);
          scopeReady.set(packet.clientId, ready);
          void ready.catch(() => {
            tasks.delete(packet.clientId);
          });
        }
        return;
      }
      if (packet.type === "disconnect") {
        void detachClient(packet.clientId);
        return;
      }
      if (packet.type !== "cdp" || !packet.message) return;
      const message = packet.message;
      void quiescence
        .command(packet.clientId, message.id, async () => {
          await scopeReady.get(packet.clientId);
          return command(packet.clientId, message);
        })
        .then(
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
      setRustBrowserReady(false, false);
      dropNativeChunks();
      const error = chrome.runtime.lastError?.message;
      console.warn("Native host disconnected", error);
      void chrome.storage.session.set({
        connected: false,
        error: error ?? "Desktop helper disconnected",
      });
      if (port === connection) port = undefined;
      const owned = [...resources.values()],
        oldTasks = [...new Set(tasks.values())];
      for (const task of oldTasks) stoppedTasks.add(task);
      const terminalResources = new Set<string>();
      for (const value of owned) {
        const encoded = JSON.stringify(value.resource);
        if (terminalResources.has(encoded)) continue;
        terminalResources.add(encoded);
        void quiescence
          .finish({
            cleanupId: crypto.randomUUID(),
            taskId: value.taskId,
            resource: value.resource,
          })
          .catch(() => {});
      }
      for (const task of oldTasks)
        if (!owned.some((value) => value.taskId === task))
          void finishLegacyTask(task).catch(() => {});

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
      cleanupProtocolVersion: 1,
      cleanupReceipts: await quiescence.receipts(),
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
installBrowserDebugger({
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
  trackTab: (tab, start) => quiescence.tab(tab, start),
});
trackTabs();
void connect();
