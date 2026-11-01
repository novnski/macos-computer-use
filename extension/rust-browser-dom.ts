import { rustFileChooser, rustSetInputFiles } from "./rust-browser-files";
import type {
  Frame,
  RustDocumentRuntime,
  FrameTree as Tree,
  FrameWorld as World,
} from "./rust-browser-frame-types";
import { Refusal, type Rule } from "./rust-browser-policy";
import type { BrowserContext, Reply, Send } from "./rust-browser-types";
import { rustDocumentOperation } from "./rust-document";
import { rustDocumentAction } from "./rust-document-actions";
import {
  rustDocumentInspect,
  rustDocumentPointInfo,
} from "./rust-document-inspect";
import { type LocatorPlan, rustLocatorNodes } from "./rust-document-locators";
import { rustDocumentSnapshot } from "./rust-document-snapshot";
import { rustDocumentTools } from "./rust-document-tools";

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
): Promise<RustDocumentRuntime> {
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
          await send("Page.getFrameTree");
          const current = await context.send(
            tabId,
            "Page.getFrameTree",
            {},
            session,
          );
          const frame = (current.frameTree as Tree | undefined)?.frame;
          if (!frame) throw new Refusal("frame_unavailable");
          checkUrl(frame.url || "about:blank");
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
          worldName: "macos-computer-use-rust-v3",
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
  for (const [pathIndex, raw] of (
    (path ?? []) as Record<string, unknown>[]
  ).entries()) {
    if (!raw || typeof raw !== "object")
      throw new Refusal("invalid_frame_scope");
    // A frame ID from a browser event can name the root itself. Include it only for
    // the first exact-ID deep lookup; selector-based paths must still select children.
    const candidates: Tree[] =
      pathIndex === 0 &&
      raw.deep === true &&
      raw.id === tree.frame.id &&
      raw.selector === undefined &&
      raw.owner === undefined
        ? [tree]
        : [];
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
      if (raw.selector !== undefined || raw.owner !== undefined) {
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
                  ...((raw.owner as LocatorPlan) ?? {
                    kind: "selector",
                    selector: { kind: "css", value: raw.selector },
                  }),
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
      if (!Number.isInteger(index) || Number(index) < -1)
        throw new Refusal("invalid_frame_scope");
      const at = Number(index) < 0 ? matches.length - 1 : Number(index);
      if (!matches[at]) throw new Refusal("frame_not_found");
      selected = matches[at];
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
      expression: `(${rustDocumentOperation.toString()})(${JSON.stringify(input)},${rustDocumentTools.toString()},${rustLocatorNodes.toString()},${rustDocumentInspect.toString()},${rustDocumentAction.toString()},${rustDocumentPointInfo.toString()},${rustDocumentSnapshot.toString()})`,
      contextId: world.context,
      returnByValue: true,
      awaitPromise: false,
      userGesture: ![
        "snapshot",
        "query",
        "geometry",
        "privacy",
        "inspect",
        "probe",
        "guard",
        "expect_input",
        "point_info",
      ].includes(operation),
      timeout: 1500,
    });
    if (reply.exceptionDetails || !(reply.result as { value?: Reply })?.value) {
      forgetRustDocuments(tabId);
      throw new Refusal("document_operation_failed");
    }
    return (reply.result as { value: Reply }).value;
  };
  const offset = async () => {
    const find = (node: Tree, path: Tree[]): Tree[] | undefined =>
      node.frame.id === selected.frame.id
        ? [...path, node]
        : (node.childFrames ?? [])
            .map((child) => find(child, [...path, node]))
            .find(Boolean);
    const chain = find(tree, []) ?? [];
    let x = 0,
      y = 0,
      outer:
        | { x: number; y: number; width: number; height: number }
        | undefined;
    const layers: {
      x: number;
      y: number;
      child: { x: number; y: number; width: number; height: number };
      geometry: Record<string, unknown>;
    }[] = [];
    for (let index = 1; index < chain.length; index++) {
      const parent = await create(chain[index - 1].frame),
        ownerSend = scopedSend(parent.session);
      const owner = await ownerSend("DOM.getFrameOwner", {
        frameId: chain[index].frame.id,
      });
      const resolved = await ownerSend("DOM.resolveNode", {
        backendNodeId: owner.backendNodeId,
        executionContextId: parent.context,
      });
      const objectId = (resolved.object as { objectId?: string })?.objectId;
      if (!objectId) throw new Refusal("frame_unavailable");
      try {
        await ownerSend("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration:
            "function(){this.scrollIntoView({block:'nearest',inline:'nearest'})}",
        });
      } finally {
        await ownerSend("Runtime.releaseObject", { objectId }).catch(() => {});
      }
    }
    for (let index = 1; index < chain.length; index++) {
      const parent = await create(chain[index - 1].frame),
        ownerSend = scopedSend(parent.session);
      const owner = await ownerSend("DOM.getFrameOwner", {
        frameId: chain[index].frame.id,
      });
      const resolved = await ownerSend("DOM.resolveNode", {
        backendNodeId: owner.backendNodeId,
        executionContextId: parent.context,
      });
      const objectId = (resolved.object as { objectId?: string })?.objectId;
      if (!objectId) throw new Refusal("frame_unavailable");
      try {
        const model = await ownerSend("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: `function(){const r=this.getBoundingClientRect(),style=getComputedStyle(this);return {x:r.left+this.clientLeft,y:r.top+this.clientTop,outer:{x:r.x,y:r.y,width:r.width,height:r.height},valid:style.transform==='none'&&Math.abs(r.width-this.offsetWidth)<1&&Math.abs(r.height-this.offsetHeight)<1};}`,
          returnByValue: true,
        });
        const value = (
          model.result as {
            value?: {
              x: number;
              y: number;
              outer: { x: number; y: number; width: number; height: number };
              valid: boolean;
            };
          }
        )?.value;
        if (!value?.valid) throw new Refusal("frame_transform_unavailable");
        const input = {
          operation: "geometry",
          task: context.task,
          rules: policy,
        };
        const result = await ownerSend("Runtime.evaluate", {
          expression: `(${rustDocumentOperation.toString()})(${JSON.stringify(input)},${rustDocumentTools.toString()},${rustLocatorNodes.toString()},${rustDocumentInspect.toString()},${rustDocumentAction.toString()},${rustDocumentPointInfo.toString()},${rustDocumentSnapshot.toString()})`,
          contextId: parent.context,
          returnByValue: true,
        });
        const geometry = (result.result as { value?: Reply })?.value;
        if (!geometry?.ok || !geometry.data || geometry.data.truncated)
          throw new Refusal("capture_geometry_incomplete");
        layers.push({ x, y, child: value.outer, geometry: geometry.data });
        x += value.x;
        y += value.y;
        outer ??= value.outer;
      } finally {
        await ownerSend("Runtime.releaseObject", { objectId }).catch(() => {});
      }
    }
    return { x, y, outer, layers };
  };
  return {
    run,
    owner: { tabId, client: context.client, task: context.task },
    send: target,
    world,
    frame: selected.frame,
    tree,
    offset,
    children: selected.childFrames ?? [],
    child: (id: string): Promise<RustDocumentRuntime> =>
      rustDocumentRuntime(
        { ...params, frame: [{ id, deep: true }] },
        tabId,
        context,
        send,
        checkUrl,
        policy,
      ),
    main: (): Promise<RustDocumentRuntime> =>
      rustDocumentRuntime(
        { ...params, frame: [] },
        tabId,
        context,
        send,
        checkUrl,
        policy,
      ),
  };
}
export async function rustLocatorOperation(
  params: Record<string, unknown>,
  runtime: Awaited<ReturnType<typeof rustDocumentRuntime>>,
  dispatched: () => void,
  input: (data: Record<string, unknown>) => Promise<Reply>,
): Promise<Reply> {
  if (params.method === "fileChooser")
    return rustFileChooser(params, runtime, dispatched);
  if (params.method === "setInputFiles" && params.backendNodeId !== undefined)
    return rustSetInputFiles(params, runtime, undefined, dispatched);
  if (params.method === "elementInfo")
    return runtime.run("point_info", {
      point: params.point,
      args: params.args,
    });
  if (params.method === "probeOverlay")
    return runtime.run("probe_overlay", {
      point: params.point,
      args: params.args,
      method: params.action,
    });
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
  if (method === "setInputFiles")
    return rustSetInputFiles(params, runtime, ref, dispatched);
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
    if (row?.inViewport === false) {
      const scrolled = await runtime.run("scroll", { ref });
      if (!scrolled.ok) return scrolled;
    }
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
    const box = probe.data?.target as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    const position = config.position as { x: number; y: number } | undefined;
    const x = box.x + (position?.x ?? box.width / 2),
      y = box.y + (position?.y ?? box.height / 2);
    if (position) {
      const hit = await runtime.run("probe", { ref, point: { x, y } });
      if (!hit.ok) return hit;
    }
    const result = await input({
      kind: method === "hover" ? "move" : "click",
      x,
      y,
      button: config.button ?? "left",
      clickCount: method === "dblclick" ? 2 : config.clickCount,
      delay: config.delay,
      keys: config.modifiers,
      ref,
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
