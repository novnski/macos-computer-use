import { leaseTab, markTab, nameTask, updateCursor } from "./activity";
import { collectRustDownload } from "./rust-browser-download";
import {
  allowedUrl,
  Refusal,
  type Rule,
  parseRules as rules,
} from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import { rustDocumentOperation } from "./rust-document";
import { surfaceCommand } from "./surfaces";

let enabled = false;
let currentRules: Rule[] = [];
const worlds = new Map<
  number,
  { frame: string; loader: string; context: number }
>();
export function forgetRustBrowser(tabId: number) {
  worlds.delete(tabId);
}
export function setRustBrowserReady(value: unknown) {
  enabled = value === true;
  currentRules = [];
  worlds.clear();
}
export function setRustBrowserPolicy(value: unknown) {
  try {
    currentRules = rules(value);
  } catch {
    enabled = false;
    currentRules = [];
  }
}
export async function rustBrowserOperation(
  params: Record<string, unknown>,
  context: BrowserContext,
): Promise<Reply> {
  let dispatched = false;
  try {
    if (!enabled) throw new Refusal("browser_policy_unavailable");
    const policy = rules(
      (params.policy as { rules?: unknown } | undefined)?.rules,
    );
    const checkUrl = (url: string) => {
      allowedUrl(url, policy);
      allowedUrl(url, currentRules);
    };
    const operation = params.operation;
    if (typeof operation !== "string") throw new Refusal("invalid_input");
    if (
      ![
        "list_tabs",
        "name_session",
        "new_tab",
        "info",
        "mark",
        "close",
        "goto",
        "reload",
        "back",
        "forward",
        "dialog",
        "resolve_dialog",
        "logs",
        "screenshot",
        "query",
        "keypress",
        "download",
        "clipboard_read",
        "clipboard_write",
        "history",
        "snapshot",
        "click",
        "fill",
        "type",
        "select",
        "check",
        "uncheck",
        "scroll",
      ].includes(operation)
    )
      throw new Refusal("unsupported_api");
    const fields: Record<string, string[]> = {
      list_tabs: ["limit", "offset"],
      name_session: ["name"],
      new_tab: ["url"],
      info: [],
      mark: ["mode"],
      close: [],
      goto: ["url"],
      reload: [],
      back: [],
      forward: [],
      dialog: [],
      resolve_dialog: ["id", "accept", "text"],
      logs: [],
      screenshot: [],
      snapshot: ["limit"],
      query: ["selector", "limit"],
      click: ["ref"],
      fill: ["ref", "text"],
      type: ["ref", "text"],
      select: ["ref", "text"],
      check: ["ref"],
      uncheck: ["ref"],
      scroll: ["ref"],
      keypress: ["ref", "key"],
      download: ["ref", "timeoutMs"],
      clipboard_read: [],
      clipboard_write: ["text"],
      history: ["queries", "from", "to", "limit"],
    };
    for (const key of Object.keys(params))
      if (!["operation", "policy", "tabId", ...fields[operation]].includes(key))
        throw new Refusal("unsupported_option");
    if (
      (operation === "snapshot" || operation === "query") &&
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) ||
        Number(params.limit) < 1 ||
        Number(params.limit) > 1000)
    )
      throw new Refusal("invalid_input");
    if (operation === "query") {
      const selector = params.selector as Record<string, unknown> | undefined;
      if (
        !selector ||
        typeof selector.value !== "string" ||
        selector.value.length > 2000 ||
        !["css", "role", "label", "placeholder", "testId", "text"].includes(
          String(selector.kind),
        ) ||
        (selector.name !== undefined && typeof selector.name !== "string") ||
        (selector.exact !== undefined && typeof selector.exact !== "boolean") ||
        Object.keys(selector).some(
          (key) => !["kind", "value", "name", "exact"].includes(key),
        )
      )
        throw new Refusal("invalid_input");
    }
    context.active();
    if (operation === "list_tabs") {
      const all = await chrome.tabs.query({});
      const offset = typeof params.offset === "number" ? params.offset : 0,
        limit = typeof params.limit === "number" ? params.limit : 200;
      if (
        !Number.isInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500
      )
        throw new Refusal("invalid_input");
      const tabs = all.slice(offset, offset + limit).map((tab) => ({
        id: tab.id,
        title: (tab.title ?? "").slice(0, 500),
        url: (tab.url ?? "").slice(0, 16384),
        active: tab.active,
      }));
      return {
        ok: true,
        data: {
          tabs,
          total: all.length,
          truncated: offset + tabs.length < all.length,
        },
      };
    }
    if (operation === "history") {
      const value = await surfaceCommand(
        "MacOSComputerUse.history",
        params,
        context.task,
        context.selected,
      );
      context.active();
      return { ok: true, data: value as Record<string, unknown> };
    }
    if (operation === "name_session") {
      if (typeof params.name !== "string" || params.name.length > 120)
        throw new Refusal("invalid_input");
      await nameTask(context.task, params.name);
      return { ok: true, data: {} };
    }
    if (operation === "new_tab") {
      if (typeof params.url !== "string" || params.url.length > 16384)
        throw new Refusal("invalid_input");
      checkUrl(params.url);
      context.active();
      dispatched = true;
      const tab = await chrome.tabs.create({ url: params.url, active: false });
      try {
        context.active();
      } catch (error) {
        if (tab.id !== undefined)
          await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
      if (tab.id !== undefined) await leaseTab(tab.id, context.task, true);
      return { ok: true, data: { tab } };
    }
    const tabId = params.tabId;
    if (
      typeof tabId !== "number" ||
      !Number.isInteger(tabId) ||
      !context.selected.has(tabId)
    )
      throw new Refusal("browser_scope_denied");
    const check = async () => {
      context.active();
      const tab = await chrome.tabs.get(tabId);
      context.active();
      checkUrl(tab.url ?? "about:blank");
      if (tab.pendingUrl) checkUrl(tab.pendingUrl);
      return tab;
    };
    const tab = await check();
    if (operation === "info") return { ok: true, data: { tab } };
    if (operation === "mark") {
      if (params.mode !== "deliverable" && params.mode !== "handoff")
        throw new Refusal("invalid_input");
      await markTab(tabId, params.mode);
      return { ok: true, data: {} };
    }
    if (operation === "close") {
      context.active();
      dispatched = true;
      await chrome.tabs.remove(tabId);
      return { ok: true, data: { delivery: "delivered_unverified" } };
    }
    await context.attach(tab);
    await check();
    const send: Send = async (method, data = {}) => {
      await check();
      return context.send(tabId, method, data);
    };
    if (operation === "goto") {
      if (typeof params.url !== "string" || params.url.length > 16384)
        throw new Refusal("invalid_input");
      checkUrl(params.url);
      await check();
      dispatched = true;
      const result = await context.send(tabId, "Page.navigate", {
        url: params.url,
      });
      if (result.errorText) throw new Error("navigation failed");
      return {
        ok: true,
        data: { delivery: "delivered_unverified", requiresObservation: true },
      };
    }
    if (operation === "reload") {
      dispatched = true;
      await send("Page.reload");
      return {
        ok: true,
        data: { delivery: "delivered_unverified", requiresObservation: true },
      };
    }
    if (operation === "back" || operation === "forward") {
      const history = (await send("Page.getNavigationHistory")) as {
        currentIndex: number;
        entries: { id: number; url: string }[];
      };
      const entry =
        history.entries[history.currentIndex + (operation === "back" ? -1 : 1)];
      if (!entry) throw new Refusal("history_entry_unavailable");
      checkUrl(entry.url);
      await check();
      dispatched = true;
      await context.send(tabId, "Page.navigateToHistoryEntry", {
        entryId: entry.id,
      });
      return {
        ok: true,
        data: { delivery: "delivered_unverified", requiresObservation: true },
      };
    }
    if (
      operation === "dialog" ||
      operation === "resolve_dialog" ||
      operation === "logs"
    ) {
      if (operation === "resolve_dialog") dispatched = true;
      const value = await surfaceCommand(
        operation === "dialog"
          ? "MacOSComputerUse.dialog"
          : operation === "logs"
            ? "MacOSComputerUse.logs"
            : "MacOSComputerUse.resolveDialog",
        params,
        context.task,
        context.selected,
      );
      return { ok: true, data: value as Record<string, unknown> };
    }
    if (operation === "clipboard_read" || operation === "clipboard_write") {
      if (
        operation === "clipboard_write" &&
        (typeof params.text !== "string" || params.text.length > 65536)
      )
        throw new Refusal("invalid_input");
      dispatched = operation === "clipboard_write";
      const data = await surfaceCommand(
        "MacOSComputerUse.clipboard",
        {
          operation: dispatched ? "writeText" : "readText",
          tabId,
          text: params.text,
        },
        context.task,
        context.selected,
      );
      context.active();
      return { ok: true, data: data as Record<string, unknown> };
    }
    const frame = (await send("Page.getFrameTree")) as {
      frameTree: { frame: { id: string; loaderId: string } };
    };
    const identity = frame.frameTree.frame;
    let world = worlds.get(tabId);
    if (
      !world ||
      world.frame !== identity.id ||
      world.loader !== identity.loaderId
    ) {
      const created = (await send("Page.createIsolatedWorld", {
        frameId: identity.id,
        worldName: "macos-computer-use-rust-v1",
        grantUniveralAccess: false,
      })) as { executionContextId: number };
      world = {
        frame: identity.id,
        loader: identity.loaderId,
        context: created.executionContextId,
      };
      worlds.set(tabId, world);
    }
    const contextId = world.context;
    const run = async (op: string) => {
      const input = {
        operation: op,
        task: context.task,
        rules: [...policy, ...currentRules],
        ...(params.selector && typeof params.selector === "object"
          ? { selector: params.selector }
          : {}),
        ...(typeof params.ref === "string" ? { ref: params.ref } : {}),
        ...(typeof params.text === "string" ? { text: params.text } : {}),
        ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
      };
      let reply: { result?: { value?: Reply }; exceptionDetails?: unknown };
      try {
        reply = await send("Runtime.evaluate", {
          expression: `(${rustDocumentOperation.toString()})(${JSON.stringify(input)})`,
          contextId,
          returnByValue: true,
          awaitPromise: false,
          timeout: 1500,
        });
      } catch (error) {
        worlds.delete(tabId);
        throw error;
      }
      if (reply.exceptionDetails || !reply.result?.value) {
        worlds.delete(tabId);
        throw new Error("document operation failed");
      }
      return reply.result.value;
    };
    if (operation === "download")
      return collectRustDownload(
        params,
        tabId,
        context,
        check,
        checkUrl,
        run,
        () => {
          dispatched = true;
        },
      );
    if (operation === "keypress") {
      if (typeof params.key !== "string" || params.key.length > 80)
        throw new Refusal("invalid_input");
      const parts = params.key.split("+");
      const key = parts.pop() ?? "";
      let modifiers = 0;
      for (const part of parts) {
        const bit = (
          {
            Control: 2,
            Ctrl: 2,
            Alt: 1,
            Option: 1,
            Shift: 8,
            Meta: 4,
            Command: 4,
            Cmd: 4,
          } as Record<string, number>
        )[part];
        if (!bit) throw new Refusal("unsupported_key");
        modifiers |= bit;
      }
      const names: Record<string, [string, number]> = {
        Enter: ["Enter", 13],
        Return: ["Enter", 13],
        Tab: ["Tab", 9],
        Escape: ["Escape", 27],
        Backspace: ["Backspace", 8],
        Delete: ["Delete", 46],
        ArrowLeft: ["ArrowLeft", 37],
        ArrowUp: ["ArrowUp", 38],
        ArrowRight: ["ArrowRight", 39],
        ArrowDown: ["ArrowDown", 40],
        Space: [" ", 32],
      };
      const value =
        names[key] ??
        (key.length === 1 ? [key, key.toUpperCase().charCodeAt(0)] : undefined);
      if (!value) throw new Refusal("unsupported_key");
      const focused = await run("focus");
      if (!focused.ok) return focused;
      const packet = {
        key: value[0],
        windowsVirtualKeyCode: value[1],
        modifiers,
      };
      dispatched = true;
      try {
        await send("Input.dispatchKeyEvent", {
          ...packet,
          type: "keyDown",
          ...(modifiers === 0 && key.length === 1 ? { text: key } : {}),
        });
      } finally {
        await context.send(tabId, "Input.dispatchKeyEvent", {
          ...packet,
          type: "keyUp",
        });
      }
      return {
        ok: true,
        data: { delivery: "delivered_unverified", requiresObservation: true },
      };
    }
    if (operation === "screenshot") {
      let changed = "unknown";
      // Captures are passive reads. A debugger banner/resize may settle during the
      // first frame; discard its bytes and acquire a new matching geometry pair.
      // Never reuse masks from a different layout, navigate, or replay any input.
      for (let attempt = 0; attempt < 3; attempt++) {
        const before = await run("geometry");
        if (!before.ok || before.data?.truncated)
          throw new Refusal("capture_geometry_incomplete");
        const picture = (await send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
          fromSurface: true,
          clip: {
            x: before.data?.scrollX,
            y: before.data?.scrollY,
            width: before.data?.width,
            height: before.data?.height,
            scale: 1,
          },
        })) as { data: string };
        const after = await run("geometry");
        if (
          after.ok &&
          JSON.stringify(before.data) === JSON.stringify(after.data)
        )
          return {
            ok: true,
            data: { ...before.data, data: picture.data, mimeType: "image/png" },
          };
        changed = after.ok
          ? (Object.keys(before.data ?? {}).find(
              (key) =>
                JSON.stringify(before.data?.[key]) !==
                JSON.stringify(after.data?.[key]),
            ) ?? "unknown")
          : "document_unavailable";
        context.active();
        if (attempt < 2)
          await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Refusal(`capture_changed_${changed.toLowerCase()}`);
    }
    if (
      ![
        "query",
        "snapshot",
        "click",
        "fill",
        "type",
        "select",
        "check",
        "uncheck",
        "scroll",
      ].includes(operation)
    )
      throw new Refusal("unsupported_api");
    dispatched = operation !== "snapshot" && operation !== "query";
    const result = await run(operation);
    if (result.ok && dispatched) {
      const box = result.data?.target as
        | { x: number; y: number; width: number; height: number }
        | undefined;
      if (box)
        await updateCursor(
          tabId,
          box.x + box.width / 2,
          box.y + box.height / 2,
          true,
        ).catch(() => {});
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      error: {
        code:
          error instanceof Refusal ? error.code : "browser_operation_failed",
        delivery: dispatched ? "unknown" : "not_delivered",
      },
    };
  }
}
