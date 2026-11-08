// Dispatch uses the entrypoint's live ownership maps and lifecycle callbacks.
import { endTask, leaseTab, markTab, updateCursor } from "./activity";
import { disposeRustBrowser, rustBrowserOperation } from "./rust-browser";
import { assertTabAllowed, assertUrlAllowed } from "./site-policy";
import { runtimeContexts, surfaceCommand } from "./surfaces";
import {
  armDownload,
  cancelDownload,
  cancelTaskDownloads,
  readDownload,
} from "./transfers";

export type Packet = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { code: number; message: string };
};
type CommandContext = {
  attached: Map<number, Set<string>>;
  nested: Map<string, number>;
  clients: Set<string>;
  scopes: Map<string, Set<number>>;
  tasks: Map<string, string>;
  stoppedTasks: Set<string>;
  assertClientActive: (clientId: string) => void;
  trackWork: <T>(client: string, work: () => Promise<T>) => Promise<T>;
  sendTrackedCommand: (
    clientId: string,
    debuggee: chrome.debugger.Debuggee & { sessionId?: string },
    method: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  emit: (clientId: string, message: Packet) => void;
  target: (tab: chrome.tabs.Tab) => Record<string, unknown>;
  resolveTarget: (clientId: string, value: unknown) => number;
  eligible: (tab: chrome.tabs.Tab) => boolean;
  attach: (tab: chrome.tabs.Tab, clientId: string) => Promise<string>;
  releaseDebugger: (tabId: number) => Promise<void>;
  releaseHeldInput: (client: string) => Promise<void>;
  detachClient: (clientId: string, exclude?: string) => Promise<void>;
  quiesceTask: (task: string, exclude?: string) => Promise<() => void>;
  diagnostic: (message: string) => void;
};
export function createCommandHandler(context: CommandContext) {
  const {
    attached,
    nested,
    clients,
    scopes,
    tasks,
    stoppedTasks,
    assertClientActive,
    trackWork,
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
    diagnostic,
  } = context;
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
    if (message.method === "MacOSComputerUse.rust") {
      return rustBrowserOperation(params, {
        client: clientId,
        track: (work) => trackWork(clientId, work),
        emit: (method, params) => emit(clientId, { method, params }),
        task: tasks.get(clientId) ?? clientId,
        connected: (id) => tasks.has(id),
        selected: scopes.get(clientId) ?? new Set(),
        active: () => assertClientActive(clientId),
        attach: (tab) => attach(tab, clientId),
        sessions: (tabId) =>
          [...nested].filter(([, id]) => id === tabId).map(([id]) => id),
        send: (tabId, method, data, sessionId) => {
          if (sessionId && nested.get(sessionId) !== tabId)
            throw new Error("browser_scope_denied");
          return sendTrackedCommand(
            clientId,
            { tabId, ...(sessionId ? { sessionId } : {}) },
            method,
            data,
          ) as Promise<Record<string, unknown>>;
        },
      });
    }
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
        top && message.method === "Runtime.enable"
          ? runtimeContexts(tabId)
          : [];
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
            navigator.userAgent.match(/Chrome\/[^ ]+/)?.[0] ??
            "Chrome/130.0.0.0",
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
            diagnostic(`Cannot attach tab ${tab.id}: ${String(error)}`),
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
        await detachClient(
          clientId,
          `command:${clientId}:${message.id ?? "none"}`,
        );
        return {};
      case "MacOSComputerUse.listTabs":
        return { tabs: await chrome.tabs.query({}) };
      case "MacOSComputerUse.command": {
        const tabId = Number(params.tabId);
        if (!scopes.get(clientId)?.has(tabId))
          throw new Error("Tab outside selected scope");
        await assertTabAllowed(tabId);
        if (params.method === "Page.navigate")
          assertUrlAllowed(
            (params.params as { url?: unknown } | undefined)?.url,
          );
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
      case "MacOSComputerUse.endTask": {
        const resume = await quiesceTask(
          taskId ?? clientId,
          `command:${clientId}:${message.id ?? "none"}`,
        );
        await Promise.all(
          [...tasks]
            .filter(([, owner]) => owner === (taskId ?? clientId))
            .map(([id]) => releaseHeldInput(id)),
        );
        await disposeRustBrowser({ task: taskId ?? clientId });
        if (taskId) await cancelTaskDownloads(taskId);
        await endTask(tasks.get(clientId) ?? clientId);
        if (taskId) stoppedTasks.delete(taskId);
        resume();
        return {};
      }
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
  return command;
}
