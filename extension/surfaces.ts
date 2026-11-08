import { nameTask, ownedTabs } from "./activity";

type Event = {
  method: string;
  params?: Record<string, unknown>;
  sequence: number;
  source: { tabId: number; sessionId?: string };
};
type Log = {
  level: "debug" | "info" | "log" | "warn" | "error";
  message: string;
  timestamp: string;
  url?: string;
};
const events = new Map<number, Event[]>();
const counters = new Map<number, number>();
const logs = new Map<number, Log[]>();
const contexts = new Map<number, Map<number, Record<string, unknown>>>();
const dialogs = new Map<
  number,
  { id: string; type: string; message: string; defaultValue: string }
>();
const viewports = new Map<string, { width: number; height: number }>();
const windowStates = new Map<number, `${chrome.windows.WindowState}`>();

export function currentJsDialog(tabId: number) {
  return dialogs.get(tabId);
}
export function forgetSurface(tabId: number) {
  events.delete(tabId);
  counters.delete(tabId);
  logs.delete(tabId);
  contexts.delete(tabId);
  dialogs.delete(tabId);
}
export function runtimeContexts(tabId: number) {
  return [...(contexts.get(tabId)?.values() ?? [])];
}
export function recordEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
) {
  const sequence = (counters.get(tabId) ?? 0) + 1;
  counters.set(tabId, sequence);
  const buffer = events.get(tabId) ?? [];
  if (JSON.stringify(params).length < 50000)
    buffer.push({
      method,
      params,
      sequence,
      source: { tabId, ...(sessionId ? { sessionId } : {}) },
    });
  if (buffer.length > 500) buffer.splice(0, buffer.length - 500);
  events.set(tabId, buffer);
  if (!sessionId) {
    if (method === "Page.javascriptDialogOpening")
      dialogs.set(tabId, {
        id: crypto.randomUUID(),
        type: String(params.type),
        message: String(params.message),
        defaultValue: String(params.defaultPrompt ?? ""),
      });
    if (method === "Page.javascriptDialogClosed") dialogs.delete(tabId);
    if (method === "Runtime.executionContextsCleared") contexts.delete(tabId);
    if (method === "Runtime.executionContextDestroyed")
      contexts.get(tabId)?.delete(Number(params.executionContextId));
    if (method === "Runtime.executionContextCreated") {
      const context = params.context as { id: number };
      const values = contexts.get(tabId) ?? new Map();
      values.set(context.id, params);
      contexts.set(tabId, values);
    }
  }
  let log: Log | undefined;
  if (method === "Runtime.consoleAPICalled") {
    const levels: Record<string, Log["level"]> = {
      warning: "warn",
      warn: "warn",
      error: "error",
      debug: "debug",
      info: "info",
    };
    const args = params.args as {
      value?: unknown;
      description?: string;
      unserializableValue?: string;
    }[];
    log = {
      level: levels[String(params.type)] ?? "log",
      message: (args ?? [])
        .map((arg) =>
          typeof arg.value === "string"
            ? arg.value
            : arg.value !== undefined
              ? JSON.stringify(arg.value)
              : (arg.unserializableValue ?? arg.description ?? "undefined"),
        )
        .join(" ")
        .slice(0, 10000),
      timestamp: new Date().toISOString(),
    };
    const stack = params.stackTrace as
      | { callFrames?: { url?: string }[] }
      | undefined;
    if (stack?.callFrames?.[0]?.url) log.url = stack.callFrames[0].url;
  } else if (method === "Log.entryAdded") {
    const entry = params.entry as { level: string; text: string; url?: string };
    log = {
      level:
        entry.level === "warning"
          ? "warn"
          : entry.level === "error"
            ? "error"
            : "info",
      message: String(entry.text).slice(0, 10000),
      timestamp: new Date().toISOString(),
      url: entry.url,
    };
  }
  if (log) {
    const buffer = logs.get(tabId) ?? [];
    buffer.push(log);
    if (buffer.length > 1000) buffer.shift();
    logs.set(tabId, buffer);
  }
}
export async function applyViewport(tabId: number, taskId: string) {
  const size = viewports.get(taskId);
  if (size)
    await chrome.debugger.sendCommand(
      { tabId },
      "Emulation.setDeviceMetricsOverride",
      { ...size, deviceScaleFactor: 1, mobile: false },
    );
}
export async function surfaceCommand(
  method: string,
  params: Record<string, unknown>,
  taskId: string,
  selected: Set<number>,
): Promise<unknown> {
  const tabId = Number(params.tabId ?? [...selected][0]);
  const requireTab = async () => {
    if (!Number.isInteger(tabId) || !selected.has(tabId))
      throw new Error("Tab is outside this connection's selected scope");
    await chrome.tabs.get(tabId);
  };
  switch (method) {
    case "MacOSComputerUse.selectedTab": {
      const tabs = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      return { id: tabs[0]?.id };
    }
    case "MacOSComputerUse.userTabs": {
      const tabs = await chrome.tabs.query({});
      return {
        tabs: await Promise.all(
          tabs
            .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
            .map(async (tab) => ({
              id: String(tab.id),
              providerTabId: String(tab.id),
              title: tab.title,
              url: tab.url,
              ...(tab.lastAccessed
                ? { lastOpened: new Date(tab.lastAccessed).toISOString() }
                : {}),
              ...(tab.groupId >= 0
                ? {
                    tabGroup: (
                      await chrome.tabGroups
                        .get(tab.groupId)
                        .catch(() => undefined)
                    )?.title,
                  }
                : {}),
            })),
        ),
      };
    }
    case "MacOSComputerUse.nameSession":
      await nameTask(taskId, String(params.name));
      return {};
    case "MacOSComputerUse.history": {
      const limit = params.limit === undefined ? 100 : Number(params.limit);
      if (!Number.isInteger(limit) || limit < 0 || limit > 1000)
        throw new Error("History limit must be 0 to 1000");
      if (!limit) return { entries: [] };
      const queries = params.queries as string[] | undefined;
      if (
        queries &&
        (!Array.isArray(queries) ||
          queries.length > 20 ||
          !queries.every((q) => typeof q === "string"))
      )
        throw new Error("History queries must contain up to 20 strings");
      // A filter that is present but unusable must refuse, not fall back to the default range.
      for (const key of ["from", "to"])
        if (params[key] !== undefined && !Number.isFinite(params[key]))
          throw new Error("History from/to must be epoch milliseconds");
      const from =
        typeof params.from === "number"
          ? params.from
          : Date.now() - 24 * 60 * 60 * 1000;
      const to = typeof params.to === "number" ? params.to : Date.now();
      const items = (
        await Promise.all(
          (queries?.length ? queries : [""]).map((text) =>
            chrome.history.search({
              text,
              startTime: from,
              endTime: to,
              maxResults: limit,
            }),
          ),
        )
      ).flat();
      const unique = [
        ...new Map(
          items.filter((item) => item.url).map((item) => [item.url, item]),
        ).values(),
      ];
      const entries = (
        await Promise.all(
          unique.map(async (item) =>
            (
              await chrome.history.getVisits({ url: item.url as string })
            )
              .filter(
                (visit) =>
                  visit.visitTime !== undefined &&
                  visit.visitTime >= from &&
                  visit.visitTime <= to,
              )
              .map((visit) => ({
                url: item.url,
                title: item.title,
                dateVisited: new Date(visit.visitTime as number).toISOString(),
              })),
          ),
        )
      ).flat();
      return {
        entries: entries
          .sort((a, b) => b.dateVisited.localeCompare(a.dateVisited))
          .slice(0, limit),
      };
    }
    case "MacOSComputerUse.clipboard":
      await requireTab();
      return { authorized: true };
    case "MacOSComputerUse.dialog":
      await requireTab();
      return { dialog: dialogs.get(tabId) ?? null };
    case "MacOSComputerUse.resolveDialog": {
      await requireTab();
      const dialog = dialogs.get(tabId);
      if (!dialog || dialog.id !== params.id)
        throw new Error("Dialog changed or closed; query it again");
      await chrome.debugger.sendCommand(
        { tabId },
        "Page.handleJavaScriptDialog",
        {
          accept: params.accept === true,
          ...(typeof params.text === "string"
            ? { promptText: params.text }
            : {}),
        },
      );
      dialogs.delete(tabId);
      return {};
    }
    case "MacOSComputerUse.logs": {
      await requireTab();
      const levels = params.levels as string[] | undefined;
      const selectedLevels = levels?.map((level) =>
        level === "warning" ? "warn" : level,
      );
      const result = (logs.get(tabId) ?? []).filter(
        (log) =>
          (!selectedLevels || selectedLevels.includes(log.level)) &&
          (!params.filter || log.message.includes(String(params.filter))),
      );
      const limit = Number(params.limit ?? 100);
      return { logs: limit === 0 ? [] : result.slice(-limit) };
    }
    case "MacOSComputerUse.events": {
      await requireTab();
      const limit = Number(params.limit ?? 100),
        timeout = Number(params.timeoutMs ?? 0);
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1000 ||
        !Number.isInteger(timeout) ||
        timeout < 0 ||
        timeout > 30000
      )
        throw new Error("Invalid CDP event limit or timeout");
      const methods = params.methods as string[] | undefined;
      if (
        methods &&
        (!Array.isArray(methods) ||
          !methods.length ||
          !methods.every((method) => typeof method === "string"))
      )
        throw new Error("Event methods must be a nonempty string array");
      const after = Number(params.afterSequence ?? counters.get(tabId) ?? 0);
      if (!Number.isInteger(after) || after < 0)
        throw new Error("Invalid event cursor");
      const deadline = Date.now() + timeout;
      let matches: Event[];
      do {
        matches = (events.get(tabId) ?? []).filter(
          (event) =>
            event.sequence > after &&
            (!methods || methods.includes(event.method)),
        );
        if (matches.length || Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      } while (!matches.length && Date.now() < deadline);
      const returned = matches.slice(0, limit),
        buffer = events.get(tabId) ?? [];
      return {
        cursor:
          matches.length > limit
            ? returned.at(-1)?.sequence
            : (counters.get(tabId) ?? after),
        events: returned,
        hasMore: matches.length > limit,
        truncated: buffer.length > 0 && after < buffer[0].sequence - 1,
      };
    }
    case "MacOSComputerUse.viewport": {
      const ids = ownedTabs(taskId);
      if (params.reset) {
        viewports.delete(taskId);
        await Promise.all(
          ids.map((tabId) =>
            chrome.debugger.sendCommand(
              { tabId },
              "Emulation.clearDeviceMetricsOverride",
            ),
          ),
        );
        return {};
      }
      const width = Number(params.width),
        height = Number(params.height);
      if (
        ![width, height].every(
          (value) => Number.isInteger(value) && value >= 100 && value <= 8192,
        )
      )
        throw new Error(
          "Viewport dimensions must be integers from 100 to 8192",
        );
      viewports.set(taskId, { width, height });
      await Promise.all(ids.map((tabId) => applyViewport(tabId, taskId)));
      return {};
    }
    case "MacOSComputerUse.visibility": {
      const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
      if (params.visible !== undefined) {
        if (typeof params.visible !== "boolean")
          throw new Error("Visibility must be a boolean");
        await Promise.all(
          windows
            .filter((win) => win.id !== undefined)
            .map(async (win) => {
              if (!params.visible && win.state !== "minimized") {
                windowStates.set(win.id as number, win.state ?? "normal");
                await chrome.windows.update(win.id as number, {
                  state: "minimized",
                });
              }
              if (params.visible && win.state === "minimized")
                await chrome.windows.update(win.id as number, {
                  state: windowStates.get(win.id as number) ?? "normal",
                });
            }),
        );
      }
      return {
        visible:
          params.visible ?? windows.some((win) => win.state !== "minimized"),
      };
    }
    default:
      throw new Error(
        `Browser-level command not supported by Chrome extension: ${method}`,
      );
  }
}
