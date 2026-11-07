import { leaseTab, markTab, nameTask, updateCursor } from "./activity";
import {
  disposeRustBindings,
  rustBrowserBinding,
} from "./rust-browser-binding";
import { rustBrowserCapture } from "./rust-browser-capture";
import {
  forgetRustDocuments,
  rustDocumentRuntime,
  rustLocatorOperation,
} from "./rust-browser-dom";
import { collectRustDownload } from "./rust-browser-download";
import {
  disposeRustHandles,
  rustBrowserEvaluate,
} from "./rust-browser-evaluate";
import {
  browserActionChildAttached,
  browserActionEvent,
  disposeBrowserActions,
  rustBrowserEvents,
  withNavigationPolicy,
} from "./rust-browser-events";
import { recordRustBrowserAction } from "./rust-browser-feedback";
import { disposeRustFileChoosers } from "./rust-browser-files";
import { rustBrowserInput } from "./rust-browser-input";
import {
  canDeferBrowserOperation,
  disposeBrowserJobs,
  pollBrowserJob,
  startBrowserJob,
} from "./rust-browser-jobs";
import { validateRustBrowserParams } from "./rust-browser-options";
import {
  allowedUrl,
  legacyReadAllowed,
  legacySiteMatch,
  Refusal,
  type Rule,
  parseRules as rules,
} from "./rust-browser-policy";
import {
  browserServiceEvent,
  disposeBrowserServices,
  runBrowserService,
} from "./rust-browser-services";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import { currentJsDialog, surfaceCommand } from "./surfaces";

let enabled = false;
let currentRules: Rule[] = [];
export async function disposeRustBrowser(
  filter: { client?: string; task?: string; tabId?: number } = {},
) {
  disposeBrowserJobs(filter);
  await Promise.allSettled([
    disposeBrowserActions(filter),
    disposeRustFileChoosers(filter),
    disposeRustBindings(filter),
    disposeRustHandles(filter),
    disposeBrowserServices(filter),
  ]);
}
export function rustBrowserEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) {
  browserActionEvent(tabId, method, params, sessionId);
  browserServiceEvent(tabId, method, params, sessionId);
}
export { browserActionChildAttached };
export function forgetRustBrowser(tabId: number) {
  const cleanup = disposeRustBrowser({ tabId });
  forgetRustDocuments(tabId);
  return cleanup;
}
export function setRustBrowserReady(value: unknown, dispose = true) {
  enabled = value === true;
  if (!enabled && dispose) void disposeRustBrowser();
  currentRules = [];
  forgetRustDocuments();
}
export function setRustBrowserPolicy(value: unknown) {
  try {
    currentRules = rules(value);
  } catch {
    enabled = false;
    currentRules = [];
    void disposeRustBrowser();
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
    const operation = validateRustBrowserParams(params),
      allowLegacy = legacyReadAllowed(operation, params),
      runtimeParams = { ...params, legacyRead: allowLegacy };
    const checkUrl = (url: string) => {
      if (!enabled) throw new Refusal("browser_policy_unavailable");
      allowedUrl(url, policy, allowLegacy);
      allowedUrl(url, currentRules, allowLegacy);
    };
    context.active();
    if (operation === "action_poll")
      return await pollBrowserJob(params, context, (url, read) => {
        if (!enabled) throw new Refusal("browser_policy_unavailable");
        allowedUrl(url, policy, read);
        allowedUrl(url, currentRules, read);
      });
    if (params.defer === true) {
      if (!canDeferBrowserOperation(operation))
        throw new Refusal("unsupported_option");
      return startBrowserJob(params, context, rustBrowserOperation);
    }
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
    if (operation === "browser_surface") {
      if (params.kind === "version")
        return {
          ok: true,
          data: {
            version:
              navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] ??
              navigator.userAgent,
          },
        };
      if (!["viewport", "visibility"].includes(String(params.kind)))
        throw new Refusal("invalid_input");
      dispatched = true;
      const data = await surfaceCommand(
        `MacOSComputerUse.${params.kind}`,
        params,
        context.task,
        context.selected,
      );
      context.active();
      return { ok: true, data: data as Record<string, unknown> };
    }
    if (operation === "user_tabs")
      return {
        ok: true,
        data: (await surfaceCommand(
          "MacOSComputerUse.userTabs",
          {},
          context.task,
          context.selected,
        )) as Record<string, unknown>,
      };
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
      const tab = await chrome.tabs.create({
        url: params.url,
        active: params.visible === true,
      });
      try {
        context.active();
      } catch (error) {
        if (tab.id !== undefined)
          await chrome.tabs.remove(tab.id).catch(() => {});
        throw error;
      }
      if (tab.id !== undefined)
        await leaseTab(
          tab.id,
          context.task,
          true,
          typeof params.sessionName === "string"
            ? params.sessionName
            : undefined,
        );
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
    if (operation === "sensitive_site") {
      const rule = legacySiteMatch(tab.url ?? "about:blank", [
        ...policy,
        ...currentRules,
      ]);
      const legacy = (
        params.policy as
          | { legacy?: { file?: string; warnings?: string[] } }
          | undefined
      )?.legacy;
      return {
        ok: true,
        data: {
          url: tab.url ?? "about:blank",
          sensitive: !!rule,
          ...(rule
            ? {
                rule:
                  rule.entry ??
                  `${rule.host}${rule.port ? `:${rule.port}` : ""}${rule.path}`,
                source: "user",
              }
            : {}),
          ...(legacy?.file ? { file: legacy.file } : {}),
          warnings: legacy?.warnings ?? [],
        },
      };
    }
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
    if (
      currentJsDialog(tabId) &&
      ![
        "dialog",
        "resolve_dialog",
        "logs",
        "events",
        "clipboard_read",
        "clipboard_write",
        "clipboard_read_items",
        "clipboard_write_items",
      ].includes(operation)
    )
      throw new Refusal("dialog_pending");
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
      const scoped =
        Array.isArray(params.frame) && params.frame.length
          ? await rustDocumentRuntime(
              runtimeParams,
              tabId,
              context,
              send,
              checkUrl,
              [...policy, ...currentRules],
            )
          : undefined;
      const navigate = () =>
        (scoped?.send ?? send)("Page.navigate", {
          url: params.url,
          ...(scoped ? { frameId: scoped.frame.id } : {}),
        });
      const result = scoped
        ? await navigate()
        : await withNavigationPolicy(tabId, context, send, checkUrl, navigate);
      if (result.errorText) throw new Error("navigation failed");
      return {
        ok: true,
        data: {
          delivery: "delivered_unverified",
          requiresObservation: true,
          loaderId: result.loaderId ?? null,
        },
      };
    }
    if (operation === "reload") {
      dispatched = true;
      await withNavigationPolicy(tabId, context, send, checkUrl, () =>
        send("Page.reload"),
      );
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
      await withNavigationPolicy(tabId, context, send, checkUrl, () =>
        context.send(tabId, "Page.navigateToHistoryEntry", {
          entryId: entry.id,
        }),
      );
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
    let runtime: Awaited<ReturnType<typeof rustDocumentRuntime>> | undefined;
    const document = async () =>
      (runtime ??= await rustDocumentRuntime(
        runtimeParams,
        tabId,
        context,
        send,
        checkUrl,
        [...policy, ...currentRules],
      ));
    const run = async (op: string, extra: Record<string, unknown> = {}) =>
      (await document()).run(op, extra);
    const record = (kind: string, result: Reply) =>
      recordRustBrowserAction(tabId, kind, result, runtime);
    const service = await runBrowserService(
      operation,
      params,
      tabId,
      context,
      send,
      check,
      checkUrl,
      () => {
        dispatched = true;
      },
      () =>
        rustBrowserOperation(
          { operation: "screenshot", tabId, policy: params.policy },
          context,
        ),
      async () => {
        const doc = await document(),
          result = await doc.run("media_source", {
            point:
              typeof params.x === "number"
                ? { x: params.x, y: params.y }
                : undefined,
          });
        return result.ok
          ? {
              ...result,
              data: { ...result.data, frameId: doc.frame.id },
              resourceSend: doc.send,
              resourceSession: doc.world.session,
            }
          : result;
      },
    );
    if (service) return service;
    if (operation === "events" || operation === "route")
      return await rustBrowserEvents(
        operation,
        params,
        tabId,
        context,
        send,
        checkUrl,
        () => {
          dispatched = true;
        },
      );
    if (operation === "frame_tree") {
      const doc = await document(),
        state = await doc.send("Runtime.evaluate", {
          expression: "document.readyState",
          contextId: doc.world.context,
          returnByValue: true,
        });
      return {
        ok: true,
        data: {
          tree: doc.tree,
          frame: doc.frame,
          readyState: (state.result as { value?: string })?.value,
        },
      };
    }
    if (operation === "locator") {
      const result = await rustLocatorOperation(
        params,
        await document(),
        () => {
          dispatched = true;
        },
        (data) =>
          rustBrowserInput(
            data,
            tabId,
            runtime as Awaited<ReturnType<typeof rustDocumentRuntime>>,
            send,
            () => {
              dispatched = true;
            },
            (method, data = {}) => context.send(tabId, method, data),
          ),
      );
      if (result.ok && dispatched) await record(String(params.method), result);
      return result;
    }
    if (operation === "binding")
      return await rustBrowserBinding(
        params,
        tabId,
        context,
        await document(),
        () => {
          dispatched = true;
        },
        checkUrl,
      );
    if (operation === "evaluate")
      return await rustBrowserEvaluate(
        params,
        tabId,
        context,
        await document(),
        () => {
          dispatched = true;
        },
      );
    if (operation === "input") {
      const result = await rustBrowserInput(
        params,
        tabId,
        await document(),
        send,
        () => {
          dispatched = true;
        },
        (method, data = {}) => context.send(tabId, method, data),
      );
      await record(String(params.kind), result);
      return result;
    }
    if (operation === "cdp") {
      const method = params.method;
      if (
        typeof method !== "string" ||
        !/^(Accessibility|CSS|DOM|DOMSnapshot|Emulation|Input|Log|Network|Page|Runtime)\./.test(
          method,
        )
      )
        throw new Refusal("unsupported_cdp_domain");
      const origin = new URL(tab.url ?? "").origin;
      if (typeof params.origin !== "string" || params.origin !== origin)
        throw new Refusal("cdp_origin_changed");
      const data = (params.params ?? {}) as Record<string, unknown>;
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new Refusal("invalid_input");
      if (method === "Page.navigate") {
        checkUrl(String(data.url));
        if (new URL(String(data.url), tab.url).origin !== origin)
          throw new Refusal("cdp_origin_changed");
      }
      if (
        /^(?:Runtime\.(?:evaluate|callFunctionOn|getProperties)|DOM\.|DOMSnapshot\.|Input\.|Accessibility\.|Page\.(?:captureScreenshot|printToPDF|getResourceContent))/.test(
          method,
        )
      ) {
        const privacy = await (await document()).run("privacy");
        if (!privacy.ok) return privacy;
      }
      dispatched = true;
      return { ok: true, data: await send(method, data) };
    }
    if (operation === "download")
      return await collectRustDownload(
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
      dispatched = true;
      const focus = await run("focus");
      if (!focus.ok) return focus;
      const result = await rustBrowserInput(
        { kind: "keypress", key: params.key },
        tabId,
        await document(),
        send,
        () => {
          dispatched = true;
        },
        (method, data = {}) => context.send(tabId, method, data),
      );
      await record("keypress", result);
      return result;
    }
    if (operation === "screenshot") {
      const selected = await document(),
        main =
          Array.isArray(params.frame) && params.frame.length
            ? await rustDocumentRuntime(
                { ...runtimeParams, frame: [] },
                tabId,
                context,
                send,
                checkUrl,
                [...policy, ...currentRules],
              )
            : selected;
      return await rustBrowserCapture(params, context, send, main, selected);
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
    if (result.ok && dispatched) await record(operation, result);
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
