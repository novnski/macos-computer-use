import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import { runtimeContexts, surfaceCommand } from "./surfaces";
import { routingCommand } from "./transfers";

type Route = {
  client: string;
  task: string;
  send: Send;
  checkUrl: (url: string) => void;
  policyOnly?: boolean;
  pending: Map<
    string,
    { packet: Record<string, unknown>; timer: ReturnType<typeof setTimeout> }
  >;
};
const routes = new Map<number, Route>();
export function browserActionEvent(
  tabId: number,
  method: string,
  params: Record<string, unknown>,
) {
  if (method !== "Fetch.requestPaused") return;
  const route = routes.get(tabId);
  if (!route) return;
  const id = String(params.requestId),
    request = params.request as { url?: string };
  try {
    route.checkUrl(String(request?.url ?? ""));
  } catch {
    void route
      .send("Fetch.failRequest", {
        requestId: id,
        errorReason: "BlockedByClient",
      })
      .catch(() => {});
    return;
  }
  if (route.policyOnly) {
    void route.send("Fetch.continueRequest", { requestId: id }).catch(() => {});
    return;
  }
  if (route.pending.size >= 100) {
    void route
      .send("Fetch.failRequest", { requestId: id, errorReason: "Aborted" })
      .catch(() => {});
    return;
  }
  const timer = setTimeout(() => {
    route.pending.delete(id);
    void route
      .send("Fetch.failRequest", { requestId: id, errorReason: "TimedOut" })
      .catch(() => {});
  }, 30000);
  route.pending.set(id, { packet: params, timer });
}
export async function disposeBrowserActions(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [tabId, route] of routes)
    if (
      (filter.client === undefined || route.client === filter.client) &&
      (filter.task === undefined || route.task === filter.task) &&
      (filter.tabId === undefined || tabId === filter.tabId)
    ) {
      routes.delete(tabId);
      for (const [requestId, pending] of route.pending) {
        clearTimeout(pending.timer);
        await chrome.debugger
          .sendCommand({ tabId }, "Fetch.failRequest", {
            requestId,
            errorReason: "Aborted",
          })
          .catch(() => {});
      }
      await routingCommand({ tabId }, route.client, "Fetch.disable", () =>
        chrome.debugger.sendCommand({ tabId }, "Fetch.disable"),
      ).catch(() => {});
    }
}
export async function withBrowserFetchPolicy<T>(
  tabId: number,
  context: BrowserContext,
  send: Send,
  checkUrl: (url: string) => void,
  action: () => Promise<T>,
): Promise<T> {
  if (routes.has(tabId)) throw new Refusal("request_interception_busy");
  const route: Route = {
    client: context.client,
    task: context.task,
    send,
    checkUrl,
    pending: new Map(),
    policyOnly: true,
  };
  routes.set(tabId, route);
  let acquired = false;
  try {
    await send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
    acquired = true;
    context.active();
    return await action();
  } finally {
    if (routes.get(tabId) === route) {
      if (acquired)
        await disposeBrowserActions({ tabId, client: context.client });
      else routes.delete(tabId);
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
  const action = params.action;
  if (action === "enable") {
    const previous = routes.get(tabId);
    if (previous && previous.client !== context.client)
      throw new Refusal("request_interception_busy");
    if (!previous) {
      const route: Route = {
        client: context.client,
        task: context.task,
        send,
        checkUrl,
        pending: new Map(),
      };
      routes.set(tabId, route);
      try {
        dispatched();
        await send("Fetch.enable", {
          patterns: [{ urlPattern: "*", requestStage: "Request" }],
        });
      } catch (error) {
        routes.delete(tabId);
        throw error;
      }
    }
    return { ok: true, data: {} };
  }
  const route = routes.get(tabId);
  if (!route || route.client !== context.client || route.task !== context.task)
    throw new Refusal("route_not_owned");
  if (action === "disable") {
    dispatched();
    await disposeBrowserActions({ tabId, client: context.client });
    return { ok: true, data: {} };
  }
  if (action === "poll")
    return {
      ok: true,
      data: {
        requests: [...route.pending.values()].map((value) => value.packet),
      },
    };
  const id = String(params.requestId),
    pending = route.pending.get(id);
  if (!pending) throw new Refusal("stale_route");
  const packet: Record<string, unknown> = { requestId: id };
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
    for (const key of ["method", "postData", "headers"])
      if (params[key] !== undefined) packet[key] = params[key];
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
  await send(method, packet);
  return { ok: true, data: { delivery: "delivered_unverified" } };
}
