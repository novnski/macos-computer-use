// One explicit download collector per tab. No browser-wide download configuration or re-fetch.
import { runtimeContexts } from "./surfaces";

type Debuggee = chrome.debugger.Debuggee & { sessionId?: string };
type Packet = Record<string, unknown>;
type Lease = {
  tabId: number;
  client: string;
  task: string;
  id: string;
  binding: string;
  world: string;
  script?: string;
  detachedScript?: string;
  contexts: Set<number>;
  mainContexts: Set<number>;
  loadingFrames: Set<string>;
  anchor?: { url: string; filename: string };
  request?: string;
  stream?: string;
  blob?: { context: number; size: number; offset: number };
  started: boolean;
  closed: boolean;
  setup?: Promise<void>;
  cleanup?: Promise<void>;
  timer: ReturnType<typeof setTimeout>;
  emit: (method: string, params: Packet) => void;
};
const leases = new Map<number, Lease>();
const routes = new Map<
  number,
  Map<string, { client: string; debuggee: Debuggee }>
>();
const limit = 64 * 1024 * 1024;
const chunkSize = 256 * 1024;
const send = (tabId: number, method: string, params: Packet = {}) =>
  chrome.debugger.sendCommand({ tabId }, method, params) as Promise<Packet>;

// Runs in an isolated world; no caller text is interpolated into executable source.
function installHook(binding: string) {
  const target = globalThis as unknown as Record<string, unknown>;
  if (target[`${binding}_state`]) return;
  const handler = (event: MouseEvent) => {
    const anchor = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement) as
      | HTMLAnchorElement
      | undefined;
    if (!anchor?.hasAttribute("download")) return;
    const url = new URL(anchor.href);
    const local = url.protocol === "blob:" || url.protocol === "data:";
    if (local) event.preventDefault();
    const notify = target[binding];
    if (typeof notify === "function")
      notify(
        JSON.stringify(
          url.href.length > 65536 || anchor.download.length > 4096
            ? {
                error:
                  "download_link_too_large: Use a Blob URL for large in-memory downloads",
              }
            : { url: url.href, filename: anchor.download, local },
        ),
      );
  };
  target[`${binding}_state`] = { handler };
  addEventListener("click", handler, true);
}

// Detached anchor.click() never reaches a window listener. Temporarily connect only that
// download link in a hidden container, dispatch the real click once, then restore its parent.
// Keep the page's existing click implementation and restore its exact descriptor on cleanup.
function installDetachedHook(name: string) {
  const target = globalThis as unknown as Record<string, unknown>;
  if (target[`${name}_detached`]) return;
  const prototype = HTMLAnchorElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "click");
  const original = prototype.click;
  const lifecycle = { active: true };
  const wrapper = function (this: HTMLAnchorElement) {
    if (
      !lifecycle.active ||
      this.isConnected ||
      !this.hasAttribute("download") ||
      !["http:", "https:", "blob:", "data:"].includes(
        new URL(this.href).protocol,
      )
    )
      return original.call(this);
    const parent = this.parentNode;
    const next = this.nextSibling;
    const holder = document.createElement("div");
    holder.hidden = true;
    holder.appendChild(this);
    document.documentElement.appendChild(holder);
    try {
      return original.call(this);
    } finally {
      if (parent)
        parent.insertBefore(this, next?.parentNode === parent ? next : null);
      else this.remove();
      holder.remove();
    }
  };
  Object.defineProperty(prototype, "click", {
    configurable: true,
    writable: true,
    value: wrapper,
  });
  target[`${name}_detached`] = { prototype, descriptor, wrapper, lifecycle };
}

function live(lease: Lease) {
  return !lease.closed && leases.get(lease.tabId) === lease;
}
async function evaluate(
  lease: Lease,
  context: number,
  fn: string,
  args: unknown[],
) {
  if (!live(lease)) throw new Error("download_cancelled: Download lease ended");
  const response = await send(lease.tabId, "Runtime.callFunctionOn", {
    executionContextId: context,
    functionDeclaration: fn,
    arguments: args.map((value) => ({ value })),
    awaitPromise: true,
    returnByValue: true,
  });
  if (response.exceptionDetails)
    throw new Error("download_body_failed: The page could not read its Blob");
  return (response.result as { value?: unknown })?.value;
}
function announce(lease: Lease, params: Packet) {
  if (!live(lease)) return;
  lease.emit("MacOSComputerUse.downloadReady", {
    ...params,
    id: lease.id,
    maxBytes: limit,
  });
}
async function failed(lease: Lease, error: unknown) {
  if (!live(lease)) return;
  lease.emit("MacOSComputerUse.downloadError", { message: String(error) });
  await release(lease);
}
async function release(lease: Lease) {
  if (lease.cleanup) return lease.cleanup;
  lease.closed = true;
  clearTimeout(lease.timer);
  lease.cleanup = (async () => {
    await lease.setup?.catch(() => {});
    // Retain the reservation until cleanup finishes, so a new owner cannot have its Fetch
    // interception disabled by this owner's delayed cleanup.
    if (lease.request)
      await send(lease.tabId, "Fetch.failRequest", {
        requestId: lease.request,
        errorReason: "Aborted",
      }).catch(() => {});
    if (lease.stream)
      await send(lease.tabId, "IO.close", { handle: lease.stream }).catch(
        () => {},
      );
    if (!lease.request && lease.loadingFrames.size)
      await send(lease.tabId, "Page.stopLoading").catch(() => {});
    await send(lease.tabId, "Fetch.disable").catch(() => {});
    if (lease.script)
      await send(lease.tabId, "Page.removeScriptToEvaluateOnNewDocument", {
        identifier: lease.script,
      }).catch(() => {});
    if (lease.detachedScript)
      await send(lease.tabId, "Page.removeScriptToEvaluateOnNewDocument", {
        identifier: lease.detachedScript,
      }).catch(() => {});
    for (const contextId of lease.mainContexts)
      await send(lease.tabId, "Runtime.callFunctionOn", {
        executionContextId: contextId,
        functionDeclaration: `function(name) { const state=globalThis[name+"_detached"]; if(state) state.lifecycle.active=false; if(state && state.prototype.click===state.wrapper) { if(state.descriptor) Object.defineProperty(state.prototype,"click",state.descriptor); else delete state.prototype.click; } delete globalThis[name+"_detached"]; }`,
        arguments: [{ value: lease.binding }],
        returnByValue: true,
      }).catch(() => {});
    for (const contextId of lease.contexts)
      await send(lease.tabId, "Runtime.callFunctionOn", {
        executionContextId: contextId,
        functionDeclaration: `function(name) { const state=globalThis[name+"_state"]; if(state) removeEventListener("click",state.handler,true); delete globalThis[name+"_state"]; }`,
        arguments: [{ value: lease.binding }],
        returnByValue: true,
      }).catch(() => {});
    await send(lease.tabId, "Runtime.removeBinding", {
      name: lease.binding,
    }).catch(() => {});
    if (leases.get(lease.tabId) === lease) leases.delete(lease.tabId);
  })();
  return lease.cleanup;
}

export async function armDownload(
  tabId: number,
  client: string,
  task: string,
  timeoutMs: number,
  emit: Lease["emit"],
  prepare: () => Promise<void>,
) {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000)
    throw new Error(
      "download_timeout_invalid: Use a timeout from 1 to 120000 ms",
    );
  const previous = leases.get(tabId);
  if (previous?.closed) await previous.cleanup;
  if (leases.has(tabId))
    throw new Error("download_busy: This tab already has a download owner");
  if (routes.has(tabId))
    throw new Error(
      "download_route_conflict: Remove this tab's Playwright request routes before collecting a download",
    );
  const id = crypto.randomUUID();
  const lease: Lease = {
    tabId,
    client,
    task,
    id,
    binding: `macosComputerUseDownload_${id.replaceAll("-", "")}`,
    world: "macos-computer-use-download-collector",
    contexts: new Set(),
    mainContexts: new Set(),
    loadingFrames: new Set(),
    started: false,
    closed: false,
    emit,
    timer: setTimeout(() => {}, 0),
  };
  leases.set(tabId, lease);
  lease.timer = setTimeout(
    () => void failed(lease, "download_timeout: Download lease expired"),
    Math.min(Math.max(timeoutMs, 1), 120000),
  );
  try {
    lease.setup = (async () => {
      await prepare();
      if (!live(lease))
        throw new Error(
          "download_cancelled: Download owner disconnected during attachment",
        );
      await send(tabId, "Page.enable");
      await send(tabId, "Runtime.enable");
      await send(tabId, "Runtime.addBinding", {
        name: lease.binding,
        executionContextName: lease.world,
      });
      const source = `(${installHook.toString()})(${JSON.stringify(lease.binding)})`;
      const registered = await send(
        tabId,
        "Page.addScriptToEvaluateOnNewDocument",
        {
          source,
          worldName: lease.world,
        },
      );
      lease.script = String(registered.identifier);
      const tree = await send(tabId, "Page.getFrameTree");
      const install = async (node: {
        frame: { id: string };
        childFrames?: (typeof node)[];
      }) => {
        const world = await send(tabId, "Page.createIsolatedWorld", {
          frameId: node.frame.id,
          worldName: lease.world,
        });
        const contextId = Number(world.executionContextId);
        lease.contexts.add(contextId);
        await send(tabId, "Runtime.evaluate", {
          expression: source,
          contextId,
        });
        for (const child of node.childFrames ?? []) await install(child);
      };
      await install(tree.frameTree as Parameters<typeof install>[0]);
      const detachedSource = `(${installDetachedHook.toString()})(${JSON.stringify(lease.binding)})`;
      const detached = await send(
        tabId,
        "Page.addScriptToEvaluateOnNewDocument",
        { source: detachedSource },
      );
      lease.detachedScript = String(detached.identifier);
      for (const row of runtimeContexts(tabId)) {
        const context = row.context as {
          id: number;
          auxData?: { isDefault?: boolean };
        };
        if (context.auxData?.isDefault !== true) continue;
        lease.mainContexts.add(context.id);
        const installed = await send(tabId, "Runtime.evaluate", {
          expression: detachedSource,
          contextId: context.id,
        });
        if (installed.exceptionDetails)
          throw new Error(
            "download_hook_unavailable: Cannot install this page's temporary download hook",
          );
      }
      if (!live(lease))
        throw new Error(
          "download_cancelled: Download owner disconnected during setup",
        );
      await send(tabId, "Fetch.enable", {
        patterns: [
          {
            urlPattern: "*",
            resourceType: "Document",
            requestStage: "Response",
          },
        ],
      });
      if (!live(lease)) {
        await send(tabId, "Fetch.disable").catch(() => {});
        throw new Error(
          "download_cancelled: Download owner disconnected during setup",
        );
      }
    })();
    await lease.setup;
    return { id, maxBytes: limit };
  } catch (error) {
    await release(lease);
    throw error;
  }
}

async function response(lease: Lease, params: Packet) {
  const requestId = String(params.requestId);
  const status = Number(params.responseStatusCode ?? 0);
  const headers = (params.responseHeaders ?? []) as {
    name: string;
    value: string;
  }[];
  const header = (name: string) =>
    headers.find((item) => item.name.toLowerCase() === name)?.value ?? "";
  const url = String((params.request as Packet)?.url ?? "");
  const anchor =
    lease.anchor &&
    new URL(lease.anchor.url).href.split("#")[0] === url.split("#")[0];
  const downloadable =
    /attachment/i.test(header("content-disposition")) ||
    /^(application\/octet-stream|application\/zip)(;|$)/i.test(
      header("content-type"),
    ) ||
    anchor;
  if (anchor && status >= 300 && status < 400 && header("location"))
    lease.anchor = {
      url: new URL(header("location"), url).href,
      filename: lease.anchor?.filename ?? "",
    };
  if ((downloadable && status >= 400) || params.responseErrorReason) {
    lease.request = requestId;
    throw new Error(
      `download_response_failed: HTTP ${status || "network error"}; no file was published`,
    );
  }
  if (lease.started || status < 200 || status >= 300 || !downloadable) {
    await send(lease.tabId, "Fetch.continueRequest", { requestId });
    return;
  }
  lease.started = true;
  lease.request = requestId;
  const length = Number(header("content-length"));
  if (length > limit)
    throw new Error("download_too_large: Download exceeds 64 MiB");
  const result = await send(lease.tabId, "Fetch.takeResponseBodyAsStream", {
    requestId,
  });
  lease.stream = String(result.stream);
  if (!live(lease)) {
    await send(lease.tabId, "IO.close", { handle: lease.stream }).catch(
      () => {},
    );
    await send(lease.tabId, "Fetch.failRequest", {
      requestId,
      errorReason: "Aborted",
    }).catch(() => {});
    return;
  }
  announce(lease, {
    url,
    disposition: header("content-disposition"),
    filename: anchor ? lease.anchor?.filename : undefined,
    expectedBytes:
      header("content-encoding") || !header("content-length")
        ? undefined
        : length,
    source: "http-response",
  });
}

async function blob(lease: Lease, context: number, input: Packet) {
  if (lease.started) return;
  lease.started = true;
  const url = String(input.url);
  const metadata = (await evaluate(
    lease,
    context,
    `async function(url,name,max) {
    const parsed=new URL(url); if(!["blob:","data:"].includes(parsed.protocol)) throw Error("Not a local Blob URL");
    if(parsed.protocol==="blob:" && parsed.origin!==location.origin) throw Error("Blob origin changed");
    const response=await fetch(url); const blob=await response.blob();
    if(blob.size>max) throw Error("Blob exceeds size limit");
    const state=globalThis[name+"_state"]; if(!state) throw Error("Download hook expired");
    state.blob=blob; return {size:blob.size};
  }`,
    [url, lease.binding, limit],
  )) as { size: number };
  if (!live(lease)) return;
  lease.blob = { context, size: metadata.size, offset: 0 };
  announce(lease, {
    url,
    filename: input.filename,
    expectedBytes: metadata.size,
    source: "blob-link",
  });
}

export function downloadEvent(
  source: Debuggee,
  method: string,
  params: Packet,
): boolean {
  if (source.tabId === undefined || source.sessionId) return false;
  const lease = leases.get(source.tabId);
  if (!lease || lease.closed) return false;
  if (method === "Page.frameStartedLoading")
    lease.loadingFrames.add(String(params.frameId));
  if (method === "Page.frameStoppedLoading")
    lease.loadingFrames.delete(String(params.frameId));
  if (method === "Runtime.executionContextCreated") {
    const context = params.context as {
      id: number;
      name: string;
      auxData?: { isDefault?: boolean };
    };
    if (context.name === lease.world) lease.contexts.add(context.id);
    if (context.auxData?.isDefault === true) lease.mainContexts.add(context.id);
  }
  if (
    method === "Runtime.bindingCalled" &&
    params.name === lease.binding &&
    lease.contexts.has(Number(params.executionContextId))
  ) {
    try {
      const input = JSON.parse(String(params.payload)) as Packet;
      if (input.error) throw new Error(String(input.error));
      if (typeof input.url !== "string" || typeof input.filename !== "string")
        throw new Error("Invalid download link");
      if (input.local === true)
        void blob(lease, Number(params.executionContextId), input).catch(
          (error) => failed(lease, error),
        );
      else lease.anchor = { url: input.url, filename: input.filename };
    } catch (error) {
      void failed(lease, error);
    }
    return true;
  }
  if (method === "Fetch.requestPaused") {
    void response(lease, params).catch((error) => failed(lease, error));
    return true;
  }
  return false;
}

export async function readDownload(tabId: number, client: string, id: string) {
  const lease = leases.get(tabId);
  if (!lease || lease.client !== client || lease.id !== id || !live(lease))
    throw new Error(
      "download_stale: Download lease is no longer owned by this connection",
    );
  if (lease.stream)
    return send(tabId, "IO.read", { handle: lease.stream, size: chunkSize });
  if (lease.blob) {
    const current = lease.blob;
    const result = await evaluate(
      lease,
      current.context,
      `async function(name,start,size) {
      const blob=globalThis[name+"_state"]?.blob; if(!blob) throw Error("Blob expired");
      const bytes=new Uint8Array(await blob.slice(start,start+size).arrayBuffer());
      let binary=""; for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
      return {data:btoa(binary),base64Encoded:true,eof:start+bytes.length>=blob.size};
    }`,
      [lease.binding, current.offset, chunkSize],
    );
    current.offset += chunkSize;
    return result;
  }
  throw new Error("download_not_ready: No download body is available");
}
export async function cancelDownload(tabId: number, client: string) {
  const lease = leases.get(tabId);
  if (lease?.client === client) await release(lease);
}
export async function cancelClientDownloads(client: string) {
  await Promise.all(
    [...leases.values()]
      .filter((lease) => lease.client === client)
      .map(release),
  );
  for (const [tabId, owners] of routes) {
    for (const [key, owner] of owners) {
      if (owner.client !== client) continue;
      await chrome.debugger
        .sendCommand(owner.debuggee, "Fetch.disable")
        .catch(() => {});
      owners.delete(key);
    }
    if (!owners.size) routes.delete(tabId);
  }
}
export async function cancelTaskDownloads(task: string) {
  await Promise.all(
    [...leases.values()]
      .filter((lease) => lease.task === task)
      .map(async (lease) => {
        await failed(lease, "download_cancelled: The owning task ended");
      }),
  );
}
export async function cancelTabDownload(tabId: number) {
  const lease = leases.get(tabId);
  if (lease)
    await failed(lease, "download_interrupted: The tab was closed or detached");
  routes.delete(tabId);
}
export async function routingCommand<T>(
  debuggee: Debuggee,
  client: string,
  method: string,
  action: () => Promise<T>,
): Promise<T> {
  const tabId = debuggee.tabId;
  if (tabId === undefined || !method.startsWith("Fetch.")) return action();
  if (leases.has(tabId))
    throw new Error(
      "download_busy: A download owns this tab's response interception",
    );
  const owners =
    routes.get(tabId) ??
    new Map<string, { client: string; debuggee: Debuggee }>();
  const key = `${client}:${debuggee.sessionId ?? "main"}`;
  if ([...owners.values()].some((owner) => owner.client !== client))
    throw new Error(
      "request_interception_busy: Another connection owns this tab's request routes",
    );
  if (method === "Fetch.enable") {
    owners.set(key, { client, debuggee });
    routes.set(tabId, owners);
  }
  try {
    const result = await action();
    if (method === "Fetch.disable") {
      owners.delete(key);
      if (!owners.size) routes.delete(tabId);
    }
    return result;
  } catch (error) {
    if (method === "Fetch.enable") {
      owners.delete(key);
      if (!owners.size) routes.delete(tabId);
    }
    throw error;
  }
}
