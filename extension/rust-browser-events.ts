import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import { runtimeContexts, surfaceCommand } from "./surfaces";
import { routingCommand } from "./transfers";

type Pending = {
  packet: Record<string, unknown>;
  rawId: string;
  timer: ReturnType<typeof setTimeout>;
};
type Route = {
  tabId: number;
  session?: string;
  client: string;
  task: string;
  send: Send;
  checkUrl: (url: string) => void;
  policyOnly: boolean;
  pending: Map<string, Pending>;
  childSend?: (session: string) => Send;
};
const routes = new Map<string, Route>();
const key = (tabId: number, session?: string) => `${tabId}:${session ?? ""}`;
export function browserActionEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
  session?: string,
) {
  if (method !== "Fetch.requestPaused") return;
  const route = routes.get(key(tabId, session));
  if (!route) return;
  const rawId = String(params.requestId),
    request = params.request as { url?: string };
  try {
    route.checkUrl(String(request?.url ?? ""));
  } catch {
    void route
      .send("Fetch.failRequest", {
        requestId: rawId,
        errorReason: "BlockedByClient",
      })
      .catch(() => {});
    return;
  }
  if (route.policyOnly) {
    void route
      .send("Fetch.continueRequest", { requestId: rawId })
      .catch(() => {});
    return;
  }
  if (route.pending.size >= 100) {
    void route
      .send("Fetch.failRequest", { requestId: rawId, errorReason: "Aborted" })
      .catch(() => {});
    return;
  }
  const id = crypto.randomUUID(),
    timer = setTimeout(() => {
      route.pending.delete(id);
      void route
        .send("Fetch.failRequest", {
          requestId: rawId,
          errorReason: "TimedOut",
        })
        .catch(() => {});
    }, 30000);
  route.pending.set(id, {
    rawId,
    timer,
    packet: {
      ...params,
      requestId: id,
      ...(session ? { sessionId: session } : {}),
    },
  });
}
export async function browserActionChildAttached(
  tabId: number,
  session: string,
) {
  const root = routes.get(key(tabId));
  if (
    !root ||
    root.policyOnly ||
    !root.childSend ||
    routes.has(key(tabId, session))
  )
    return;
  const route: Route = {
    ...root,
    session,
    send: root.childSend(session),
    pending: new Map(),
  };
  routes.set(key(tabId, session), route);
  try {
    await route.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
  } catch {
    routes.delete(key(tabId, session));
  }
}
export async function disposeBrowserActions(filter: {
  client?: string;
  task?: string;
  tabId?: number;
  scope?: string;
  userOnly?: boolean;
}) {
  for (const [id, route] of routes)
    if (
      (filter.client === undefined || route.client === filter.client) &&
      (filter.task === undefined || route.task === filter.task) &&
      (filter.tabId === undefined || route.tabId === filter.tabId) &&
      (filter.scope === undefined || filter.scope === id) &&
      (!filter.userOnly || !route.policyOnly)
    ) {
      routes.delete(id);
      const debuggee = {
        tabId: route.tabId,
        ...(route.session ? { sessionId: route.session } : {}),
      };
      for (const pending of route.pending.values()) {
        clearTimeout(pending.timer);
        await chrome.debugger
          .sendCommand(debuggee, "Fetch.failRequest", {
            requestId: pending.rawId,
            errorReason: "Aborted",
          })
          .catch(() => {});
      }
      await routingCommand(debuggee, route.client, "Fetch.disable", () =>
        chrome.debugger.sendCommand(debuggee, "Fetch.disable"),
      ).catch(() => {});
    }
}
/**
 * Runs a navigation with every request checked against the policy, so a server redirect to a
 * blocked site fails before its request leaves. A tab that already has a route is checked by that
 * route. Any refused URL becomes site_blocked_by_user rather than a bare navigation failure. With
 * `session` (an out-of-process frame), that frame's own target is intercepted as well as the tab's.
 */
export async function withNavigationPolicy<T>(
  tabId: number,
  context: BrowserContext,
  send: Send,
  checkUrl: (url: string) => void,
  navigate: () => Promise<T>,
  session?: string,
): Promise<T> {
  if ([...routes.values()].some((route) => route.tabId === tabId))
    return navigate();
  let refused: unknown;
  const guarded = (url: string) => {
    try {
      checkUrl(url);
    } catch (error) {
      refused ??= error;
      throw error;
    }
  };
  const tab = () =>
    withBrowserFetchPolicy(tabId, context, send, guarded, navigate);
  const result = session
    ? await withBrowserFetchPolicy(
        tabId,
        context,
        (method, data = {}) => context.send(tabId, method, data, session),
        guarded,
        tab,
        session,
      )
    : await tab();
  if (refused) throw refused;
  return result;
}
export async function withBrowserFetchPolicy<T>(
  tabId: number,
  context: BrowserContext,
  send: Send,
  checkUrl: (url: string) => void,
  action: () => Promise<T>,
  session?: string,
): Promise<T> {
  const id = key(tabId, session);
  if (
    routes.has(id) ||
    [...routes.values()].some(
      (route) => route.tabId === tabId && !route.policyOnly,
    )
  )
    throw new Refusal("request_interception_busy");
  const route: Route = {
    tabId,
    session,
    client: context.client,
    task: context.task,
    send,
    checkUrl,
    pending: new Map(),
    policyOnly: true,
  };
  routes.set(id, route);
  let acquired = false;
  try {
    await send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
    acquired = true;
    context.active();
    return await action();
  } finally {
    if (routes.get(id) === route) {
      if (acquired) await disposeBrowserActions({ scope: id });
      else routes.delete(id);
    }
  }
}
export async function rustBrowserEvents(
  operation: string,
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  checkUrl: (url: string) => void,
  dispatched: () => void,
): Promise<Reply> {
  if (operation === "events") {
    if (params.enable === true) {
      await send("Network.enable");
      await send("Runtime.enable");
      await send("Page.enable");
    }
    const data = await surfaceCommand(
      "MacOSComputerUse.events",
      {
        ...params,
        tabId,
        timeoutMs: Math.min(Number(params.timeoutMs ?? 0), 1000),
      },
      context.task,
      context.selected,
    );
    context.active();
    const reply = data as {
      events?: { method: string; params?: Record<string, unknown> }[];
    };
    for (const event of reply.events ?? [])
      if (event.method === "Runtime.bindingCalled" && event.params) {
        const source = runtimeContexts(tabId).find(
          (value) =>
            (value.context as { id?: number })?.id ===
            event.params?.executionContextId,
        );
        const frameId = (
          source?.context as { auxData?: { frameId?: string } } | undefined
        )?.auxData?.frameId;
        if (frameId) event.params = { ...event.params, frameId };
      }
    return { ok: true, data: data as Record<string, unknown> };
  }
  const action = params.action,
    rootId = key(tabId);
  if (action === "enable") {
    const group = [...routes.values()].filter((route) => route.tabId === tabId);
    if (
      group.some((route) => route.client !== context.client || route.policyOnly)
    )
      throw new Refusal("request_interception_busy");
    const childSend =
      (session: string): Send =>
      async (method, data = {}) => {
        await send("Page.getFrameTree");
        context.active();
        const current = await context.send(
          tabId,
          "Page.getFrameTree",
          {},
          session,
        );
        const frame = (
          current.frameTree as { frame?: { url?: string } } | undefined
        )?.frame;
        if (!frame) throw new Refusal("frame_unavailable");
        checkUrl(frame.url ?? "about:blank");
        return context.send(tabId, method, data, session);
      };
    const added: string[] = [];
    try {
      for (const session of [undefined, ...(context.sessions?.(tabId) ?? [])]) {
        const id = key(tabId, session);
        if (routes.has(id)) continue;
        const route: Route = {
          tabId,
          session,
          client: context.client,
          task: context.task,
          send: session ? childSend(session) : send,
          checkUrl,
          pending: new Map(),
          policyOnly: false,
          childSend,
        };
        routes.set(id, route);
        added.push(id);
        dispatched();
        await route.send("Fetch.enable", {
          patterns: [{ urlPattern: "*", requestStage: "Request" }],
        });
      }
    } catch (error) {
      for (const scope of added) await disposeBrowserActions({ scope });
      throw error;
    }
    return { ok: true, data: {} };
  }
  const group = [...routes.values()].filter(
    (route) =>
      route.tabId === tabId &&
      route.client === context.client &&
      route.task === context.task &&
      !route.policyOnly,
  );
  if (!group.length || !routes.has(rootId))
    throw new Refusal("route_not_owned");
  if (action === "disable") {
    dispatched();
    await disposeBrowserActions({
      tabId,
      client: context.client,
      userOnly: true,
    });
    return { ok: true, data: {} };
  }
  if (action === "poll")
    return {
      ok: true,
      data: {
        requests: group.flatMap((route) =>
          [...route.pending.values()].map((value) => value.packet),
        ),
      },
    };
  const id = String(params.requestId),
    route = group.find((route) => route.pending.has(id)),
    pending = route?.pending.get(id);
  if (!route || !pending) throw new Refusal("stale_route");
  const packet: Record<string, unknown> = { requestId: pending.rawId };
  let method: string;
  if (action === "abort") {
    method = "Fetch.failRequest";
    packet.errorReason = String(params.errorReason ?? "Failed");
  } else if (action === "continue") {
    method = "Fetch.continueRequest";
    if (params.url !== undefined) {
      if (typeof params.url !== "string") throw new Refusal("invalid_input");
      checkUrl(params.url);
      packet.url = params.url;
    }
    for (const name of ["method", "postData", "headers"])
      if (params[name] !== undefined) packet[name] = params[name];
  } else if (action === "fulfill") {
    method = "Fetch.fulfillRequest";
    const status = Number(params.status ?? 200);
    if (
      !Number.isInteger(status) ||
      status < 100 ||
      status > 599 ||
      typeof params.body !== "string" ||
      params.body.length > 700000
    )
      throw new Refusal("invalid_input");
    packet.responseCode = status;
    packet.body = params.body;
    packet.responseHeaders = params.headers ?? [];
  } else throw new Refusal("invalid_input");
  if (
    params.headers !== undefined &&
    (!Array.isArray(params.headers) ||
      params.headers.length > 200 ||
      params.headers.some(
        (header) =>
          !header ||
          typeof header.name !== "string" ||
          typeof header.value !== "string" ||
          /[\r\n]/.test(header.name + header.value),
      ))
  )
    throw new Refusal("invalid_input");
  dispatched();
  route.pending.delete(id);
  clearTimeout(pending.timer);
  await route.send(method, packet);
  return { ok: true, data: { delivery: "delivered_unverified" } };
}
