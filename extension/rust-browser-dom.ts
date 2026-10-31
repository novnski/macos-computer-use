import { Refusal, type Rule } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import { rustDocumentOperation } from "./rust-document";
import { rustDocumentAction } from "./rust-document-actions";
import { rustDocumentInspect } from "./rust-document-inspect";
import { type LocatorPlan, rustLocatorNodes } from "./rust-document-locators";
import { rustDocumentTools } from "./rust-document-tools";

type Frame = {
  id: string;
  loaderId: string;
  url: string;
  name?: string;
  parentId?: string;
};
type Tree = { frame: Frame; childFrames?: Tree[] };
type World = {
  frame: string;
  loader: string;
  context: number;
  session?: string;
};
const worlds = new Map<number, Map<string, World>>();
export function forgetRustDocuments(tabId?: number) {
  if (tabId === undefined) worlds.clear();
  else worlds.delete(tabId);
}
export async function rustDocumentRuntime(
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  send: Send,
  checkUrl: (url: string) => void,
  policy: Rule[],
) {
  const tree = (await send("Page.getFrameTree")).frameTree as Tree;
  for (const session of context.sessions?.(tabId) ?? []) {
    const child = await context
      .send(tabId, "Page.getFrameTree", {}, session)
      .catch(() => undefined);
    const subtree = child?.frameTree as Tree | undefined;
    if (!subtree) continue;
    const queue = [tree];
    while (queue.length) {
      const current = queue.pop();
      if (current?.frame.id === subtree.frame.id) {
        current.childFrames = subtree.childFrames;
        break;
      }
      queue.push(...(current?.childFrames ?? []));
    }
  }
  if (!tree?.frame?.id) throw new Refusal("frame_unavailable");
  const scopedSend = (session?: string): Send =>
    session
      ? async (method, data = {}) => {
          context.active();
          return context.send(tabId, method, data, session);
        }
      : send;
  const create = async (frame: Frame): Promise<World> => {
    checkUrl(frame.url || "about:blank");
    const cache = worlds.get(tabId) ?? new Map<string, World>();
    worlds.set(tabId, cache);
    const cached = cache.get(frame.id);
    if (cached?.loader === frame.loaderId) return cached;
    const sessions: [string | undefined, ...string[]] = [
      undefined,
      ...(context.sessions?.(tabId) ?? []),
    ];
    for (const session of sessions) {
      const target = scopedSend(session);
      if (session) {
        const candidate = await target("Page.getFrameTree").catch(
          () => undefined,
        );
        if ((candidate?.frameTree as Tree | undefined)?.frame.id !== frame.id)
          continue;
      }
      try {
        const value = await target("Page.createIsolatedWorld", {
          frameId: frame.id,
          worldName: "macos-computer-use-rust-v2",
          grantUniveralAccess: false,
        });
        const world = {
          frame: frame.id,
          loader: frame.loaderId,
          context: Number(value.executionContextId),
          session,
        };
        if (!Number.isInteger(world.context))
          throw new Refusal("frame_unavailable");
        cache.set(frame.id, world);
        return world;
      } catch (error) {
        if (session === sessions.at(-1)) throw error;
      }
    }
    throw new Refusal("frame_unavailable");
  };
  let selected = tree;
  const path = params.frame;
  if (path !== undefined && (!Array.isArray(path) || path.length > 12))
    throw new Refusal("invalid_frame_scope");
  for (const raw of (path ?? []) as Record<string, unknown>[]) {
    if (!raw || typeof raw !== "object")
      throw new Refusal("invalid_frame_scope");
    const candidates: Tree[] = [];
    const collect = (node: Tree) => {
      for (const child of node.childFrames ?? []) {
        candidates.push(child);
        if (raw.deep === true) collect(child);
      }
    };
    collect(selected);
    const parent = await create(selected.frame),
      target = scopedSend(parent.session);
    const matches: Tree[] = [];
    for (const child of candidates) {
      if (raw.id !== undefined && child.frame.id !== raw.id) continue;
      if (raw.name !== undefined && child.frame.name !== raw.name) continue;
      if (raw.url !== undefined) {
        const matcher = raw.url;
        if (
          typeof matcher === "string"
            ? child.frame.url !== matcher
            : !(
                matcher &&
                typeof matcher === "object" &&
                new RegExp(
                  String((matcher as { source: unknown }).source),
                  String((matcher as { flags: unknown }).flags),
                ).test(child.frame.url)
              )
        )
          continue;
      }
      if (raw.selector !== undefined) {
        const owner = await target("DOM.getFrameOwner", {
          frameId: child.frame.id,
        });
        const remote = await target("DOM.resolveNode", {
          backendNodeId: owner.backendNodeId,
          executionContextId: parent.context,
        });
        const objectId = (remote.object as { objectId?: string })?.objectId;
        if (!objectId) continue;
        try {
          const probe = await target("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: `function(plan){const tools=(${rustDocumentTools.toString()})({rules:[]},{documentId:''});return (${rustLocatorNodes.toString()})(plan,tools).includes(this);}`,
            arguments: [
              {
                value: {
                  kind: "selector",
                  selector: { kind: "css", value: raw.selector },
                },
              },
            ],
            returnByValue: true,
          });
          if (!(probe.result as { value?: boolean })?.value) continue;
        } finally {
          await target("Runtime.releaseObject", { objectId }).catch(() => {});
        }
      }
      matches.push(child);
    }
    const index = raw.index;
    if (index !== undefined) {
      if (!Number.isInteger(index) || Number(index) < 0)
        throw new Refusal("invalid_frame_scope");
      if (!matches[Number(index)]) throw new Refusal("frame_not_found");
      selected = matches[Number(index)];
    } else {
      if (matches.length !== 1)
        throw new Refusal(
          matches.length ? "strict_mode_violation" : "frame_not_found",
        );
      selected = matches[0];
    }
  }
  const world = await create(selected.frame),
    target = scopedSend(world.session);
  const run = async (
    operation: string,
    extra: Record<string, unknown> = {},
  ): Promise<Reply> => {
    const input = {
      ...params,
      ...extra,
      operation,
      task: context.task,
      rules: policy,
    };
    const reply = await target("Runtime.evaluate", {
      expression: `(${rustDocumentOperation.toString()})(${JSON.stringify(input)},${rustDocumentTools.toString()},${rustLocatorNodes.toString()},${rustDocumentInspect.toString()},${rustDocumentAction.toString()})`,
      contextId: world.context,
      returnByValue: true,
      awaitPromise: false,
      timeout: 1500,
    });
    if (reply.exceptionDetails || !(reply.result as { value?: Reply })?.value) {
      forgetRustDocuments(tabId);
      throw new Refusal("document_operation_failed");
    }
    return (reply.result as { value: Reply }).value;
  };
  return { run, send: target, world, frame: selected.frame, tree };
}
export async function rustLocatorOperation(
  params: Record<string, unknown>,
  runtime: Awaited<ReturnType<typeof rustDocumentRuntime>>,
  dispatched: () => void,
  input: (data: Record<string, unknown>) => Promise<Reply>,
): Promise<Reply> {
  const plan = params.plan as LocatorPlan | undefined;
  if (plan && JSON.stringify(plan).length > 24000)
    throw new Refusal("invalid_selector");
  const method = params.method;
  if (typeof method !== "string") throw new Refusal("invalid_input");
  const config = (params.options ?? {}) as Record<string, unknown>;
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Refusal("invalid_input");
  for (const key of Object.keys(config))
    if (
      ![
        "timeout",
        "timeoutMs",
        "force",
        "trial",
        "position",
        "button",
        "clickCount",
        "delay",
        "noWaitAfter",
        "modifiers",
      ].includes(key)
    )
      throw new Refusal("unsupported_option");
  const args = Array.isArray(params.args) ? params.args : [];
  let ref = params.ref,
    row: Record<string, unknown> | undefined;
  if (plan) {
    const queried = await runtime.run("query", { plan, limit: 1000 });
    if (!queried.ok) return queried;
    if (queried.data?.truncated) throw new Refusal("locator_incomplete");
    const rows = queried.data?.elements as Record<string, unknown>[];
    if (method === "count") return { ok: true, data: { value: rows.length } };
    if (method === "allTextContents" || method === "allInnerTexts")
      return { ok: true, data: { value: rows.map((row) => row.text) } };
    if (method === "isVisible" || method === "isHidden") {
      if (rows.length > 1) throw new Refusal("strict_mode_violation");
      const visible = rows.length === 1 && rows[0].visible === true;
      return {
        ok: true,
        data: { value: method === "isVisible" ? visible : !visible },
      };
    }
    if (rows.length !== 1)
      throw new Refusal(
        rows.length ? "strict_mode_violation" : "locator_not_found",
      );
    row = rows[0];
    ref = row.ref;
  }
  if (params.focused === true) {
    const queried = await runtime.run("query", {
      plan: { kind: "selector", selector: { kind: "css", value: ":focus" } },
      limit: 1,
    });
    if (!queried.ok) return queried;
    ref = (queried.data?.elements as { ref: string }[])?.[0]?.ref;
  }
  if (typeof ref !== "string") throw new Refusal("stale_ref");
  if (method === "resolve") return { ok: true, data: row ?? { ref } };
  const operations: Record<string, string> = {
    fill: "fill",
    type: "type",
    check: "check",
    uncheck: "uncheck",
    selectOption: "select",
    scroll: "scroll",
    focus: "focus",
    selectText: "select_text",
    pasteHTML: "paste_html",
    dispatchEvent: "dispatch",
    scrollBy: "scroll_by",
    blur: "blur",
  };
  if (operations[method]) {
    const op = operations[method];
    if (
      ["fill", "type", "pasteHTML"].includes(method) &&
      typeof args[0] !== "string"
    )
      throw new Refusal("invalid_input");
    if (config.trial === true) return runtime.run("probe", { ref });
    dispatched();
    return runtime.run(op, {
      ref,
      text: typeof args[0] === "string" ? args[0] : undefined,
      args:
        method === "selectText"
          ? [args[1] ?? {}]
          : method === "dispatchEvent"
            ? [args[1] ?? {}]
            : args,
    });
  }
  if (["click", "dblclick", "hover", "press"].includes(method)) {
    const probe = await runtime.run("probe", { ref });
    if (!probe.ok) return probe;
    if (config.trial === true) return { ok: true, data: {} };
    if (method === "press") {
      if (typeof args[0] !== "string") throw new Refusal("invalid_input");
      dispatched();
      const focus = await runtime.run("focus", { ref });
      if (!focus.ok) return focus;
      return input({ kind: "keypress", key: args[0], delay: config.delay });
    }
    if (
      method === "click" &&
      (!config.button || config.button === "left" || config.button === "l") &&
      !config.modifiers &&
      !config.clickCount &&
      !config.delay
    ) {
      dispatched();
      return runtime.run("click", { ref });
    }
    const box = probe.data?.target as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    const position = config.position as { x: number; y: number } | undefined;
    const x = box.x + (position?.x ?? box.width / 2),
      y = box.y + (position?.y ?? box.height / 2);
    const result = await input({
      kind: method === "hover" ? "move" : "click",
      x,
      y,
      button: config.button ?? "left",
      clickCount: method === "dblclick" ? 2 : config.clickCount,
      delay: config.delay,
      keys: config.modifiers,
    });
    return result;
  }
  return runtime.run("inspect", { ref, method, args });
}

export async function mainRustDocument(
  runtime: Awaited<ReturnType<typeof rustDocumentRuntime>>,
): Promise<string> {
  const remote = await runtime.send("Runtime.evaluate", {
    expression: "document",
    contextId: runtime.world.context,
  });
  const objectId = (remote.result as { objectId?: string })?.objectId;
  if (!objectId) throw new Refusal("frame_unavailable");
  try {
    const described = await runtime.send("DOM.describeNode", { objectId });
    const resolved = await runtime.send("DOM.resolveNode", {
      backendNodeId: (described.node as { backendNodeId: number })
        .backendNodeId,
    });
    const id = (resolved.object as { objectId?: string })?.objectId;
    if (!id) throw new Refusal("frame_unavailable");
    return id;
  } finally {
    await runtime.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}
