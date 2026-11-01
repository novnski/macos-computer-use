import { mainRustDocument, type rustDocumentRuntime } from "./rust-browser-dom";
import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply } from "./rust-browser-types";
import { rustLocatorNodes } from "./rust-document-locators";
import { rustDocumentTools } from "./rust-document-tools";

type Handle = {
  client: string;
  task: string;
  tab: number;
  frame: string;
  loader: string;
  objectId: string;
  send: Awaited<ReturnType<typeof rustDocumentRuntime>>["send"];
};
const handles = new Map<string, Handle>();
type Job = {
  client: string;
  task: string;
  tab: number;
  frame: string;
  loader: string;
  result?: Reply;
  error?: string;
  timer: ReturnType<typeof setTimeout>;
};
const jobs = new Map<string, Job>();
export async function disposeRustHandles(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [id, job] of jobs)
    if (
      (filter.client === undefined || filter.client === job.client) &&
      (filter.task === undefined || filter.task === job.task) &&
      (filter.tabId === undefined || filter.tabId === job.tab)
    ) {
      clearTimeout(job.timer);
      jobs.delete(id);
    }
  for (const [id, handle] of handles)
    if (
      (filter.client === undefined || filter.client === handle.client) &&
      (filter.task === undefined || filter.task === handle.task) &&
      (filter.tabId === undefined || filter.tabId === handle.tab)
    ) {
      handles.delete(id);
      await chrome.debugger
        .sendCommand({ tabId: handle.tab }, "Runtime.releaseObject", {
          objectId: handle.objectId,
        })
        .catch(() => {});
    }
}
export async function rustBrowserEvaluate(
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  runtime: Awaited<ReturnType<typeof rustDocumentRuntime>>,
  dispatched: () => void,
): Promise<Reply> {
  const method = params.method ?? "evaluate";
  const source = params.source;
  if (method === "poll") {
    const job = jobs.get(String(params.jobId));
    if (
      !job ||
      job.client !== context.client ||
      job.task !== context.task ||
      job.tab !== tabId ||
      job.frame !== runtime.frame.id ||
      job.loader !== runtime.frame.loaderId
    )
      throw new Refusal("stale_evaluation");
    if (job.error) {
      jobs.delete(String(params.jobId));
      clearTimeout(job.timer);
      return { ok: false, error: { code: job.error, delivery: "unknown" } };
    }
    if (!job.result) return { ok: true, data: { pending: true } };
    jobs.delete(String(params.jobId));
    clearTimeout(job.timer);
    return job.result;
  }
  if (
    method !== "dispose" &&
    method !== "jsonValue" &&
    method !== "getProperties" &&
    method !== "getProperty" &&
    method !== "backendHandle" &&
    method !== "elementRef" &&
    method !== "handleFrame" &&
    (typeof source !== "string" || source.length > 50000)
  )
    throw new Refusal("invalid_evaluation");
  const get = (id: unknown) => {
    const handle = handles.get(String(id));
    if (
      !handle ||
      handle.client !== context.client ||
      handle.task !== context.task ||
      handle.tab !== tabId ||
      handle.frame !== runtime.frame.id ||
      handle.loader !== runtime.frame.loaderId
    )
      throw new Refusal("stale_handle");
    return handle;
  };
  const handle =
    params.handleId === undefined ? undefined : get(params.handleId);
  if (method === "backendHandle") {
    if (
      !Number.isInteger(params.backendNodeId) ||
      (params.loaderId !== undefined &&
        params.loaderId !== runtime.frame.loaderId)
    )
      throw new Refusal("stale_handle");
    const remote = await runtime.send("DOM.resolveNode", {
      backendNodeId: params.backendNodeId,
      executionContextId: runtime.world.context,
    });
    const isolated = (remote.object as { objectId?: string })?.objectId;
    if (!isolated) throw new Refusal("stale_handle");
    try {
      const proof = await runtime.send("Runtime.callFunctionOn", {
        objectId: isolated,
        functionDeclaration:
          "function(){return this instanceof Element&&this.isConnected&&this.ownerDocument===document}",
        returnByValue: true,
      });
      if (!(proof.result as { value?: boolean })?.value)
        throw new Refusal("stale_handle");
      const main = await runtime.send("DOM.resolveNode", {
        backendNodeId: params.backendNodeId,
      });
      return {
        ok: true,
        data: { handle: await store(main.object as Record<string, unknown>) },
      };
    } finally {
      await runtime
        .send("Runtime.releaseObject", { objectId: isolated })
        .catch(() => {});
    }
  }
  if (method === "handleFrame") {
    if (!handle) throw new Refusal("stale_handle");
    if (params.kind === "owner") {
      const frame = await ownerFrame(handle.objectId);
      return { ok: true, data: { frameId: frame.id } };
    }
    if (params.kind !== "content") throw new Refusal("invalid_input");
    const described = await runtime.send("DOM.describeNode", {
      objectId: handle.objectId,
      depth: 1,
    });
    const node = described.node as {
      nodeName: string;
      frameId?: string;
      contentDocument?: { frameId?: string };
    };
    return {
      ok: true,
      data: {
        frameId: ["IFRAME", "FRAME"].includes(node.nodeName)
          ? (node.frameId ?? node.contentDocument?.frameId ?? null)
          : null,
      },
    };
  }
  if (method === "elementRef") {
    if (!handle) throw new Refusal("stale_handle");
    await runtime.run("geometry");
    const described = await runtime.send("DOM.describeNode", {
      objectId: handle.objectId,
    });
    const resolved = await runtime.send("DOM.resolveNode", {
      backendNodeId: (described.node as { backendNodeId: number })
        ?.backendNodeId,
      executionContextId: runtime.world.context,
    });
    const objectId = (resolved.object as { objectId?: string })?.objectId;
    if (!objectId) throw new Refusal("stale_handle");
    try {
      const result = await runtime.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function(task){if(!(this instanceof Element)||!this.isConnected||this.ownerDocument!==document)throw new Error('stale_handle');const world=globalThis.__mcuRustDocument;if(!world)throw new Error('stale_handle');const tools=(${rustDocumentTools.toString()})({rules:[]},world),id=crypto.randomUUID(),role=tools.role(this),name=tools.name(this),href=this instanceof HTMLAnchorElement?this.href:undefined;let ref=world.nodeRefs.get(this);if(!ref){ref='@'+world.documentId+':e'+world.nextNode++;world.nodeRefs.set(this,ref);}const entries=new Map(world.snapshots.get(task)?.entries??[]);entries.set(ref,{node:this,role,name,href});world.snapshots.set(task,{id,at:performance.now(),url:location.href,inputGeneration:world.inputGeneration,acknowledged:performance.now()-world.lastInput>=750,entries});return {ref};}`,
        arguments: [{ value: context.task }],
        returnByValue: true,
      });
      if (result.exceptionDetails) throw new Refusal("stale_handle");
      return {
        ok: true,
        data: (result.result as { value: Record<string, unknown> }).value,
      };
    } finally {
      await runtime.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
  if (method === "dispose") {
    if (handle) {
      handles.delete(String(params.handleId));
      await handle.send("Runtime.releaseObject", { objectId: handle.objectId });
    }
    return { ok: true, data: {} };
  }
  // Page evaluation is intentionally treated as an action and cannot inspect password-bearing
  // documents through a parent node, closures or arbitrary user JavaScript.
  const privacy = await runtime.run("privacy");
  if (!privacy.ok)
    throw new Refusal(privacy.error?.code ?? "evaluation_privacy_incomplete");
  if (method === "getProperties") {
    if (!handle) throw new Refusal("stale_handle");
    const properties = await runtime.send("Runtime.getProperties", {
      objectId: handle.objectId,
      ownProperties: true,
    });
    const result: Record<string, unknown> = {};
    for (const property of (
      (properties.result ?? []) as {
        name: string;
        enumerable?: boolean;
        value?: Record<string, unknown>;
      }[]
    ).slice(0, 100))
      if (property.enumerable && property.value)
        result[property.name] = await store(property.value);
    return { ok: true, data: { properties: result } };
  }
  const requested = params.handles ?? [];
  if (
    !Array.isArray(requested) ||
    requested.length > 100 ||
    requested.some((id) => typeof id !== "string")
  )
    throw new Refusal("invalid_handle_arguments");
  const handleArgs = requested.map((id) => ({ objectId: get(id).objectId }));
  const literal = params.value as
    | { value?: unknown; unserializableValue?: string }
    | undefined;
  if (method === "valueEvaluate" && (!literal || typeof literal !== "object"))
    throw new Refusal("invalid_evaluation");
  const valueArg =
    literal?.unserializableValue !== undefined
      ? { unserializableValue: literal.unserializableValue }
      : { value: literal?.value };
  const object = handle?.objectId ?? (await mainRustDocument(runtime));
  const args: Record<string, unknown>[] = [
    { value: source ?? "" },
    { value: params.arg },
    { value: params.plan },
    { value: params.all === true },
    { value: method },
    valueArg,
    ...handleArgs,
  ];
  const declaration = `function(source,arg,plan,all,method,value,...handles){
    const restore=(input,depth=0)=>{if(depth>64)throw new Error('invalid_handle_arguments');if(input&&typeof input==='object'){if(Object.prototype.hasOwnProperty.call(input,'$mcuValue')){if(Object.keys(input).length!==1||typeof input.$mcuValue!=='string')throw new Error('invalid_handle_arguments');const special=input.$mcuValue;if(special==='undefined')return undefined;if(special==='NaN')return NaN;if(special==='Infinity')return Infinity;if(special==='-Infinity')return -Infinity;if(special==='-0')return -0;if(/^-?\\d+n$/.test(special))return BigInt(special.slice(0,-1));throw new Error('invalid_handle_arguments');}if(Object.prototype.hasOwnProperty.call(input,'$mcuHandle')){if(Object.keys(input).length!==1||!Number.isInteger(input.$mcuHandle)||input.$mcuHandle<0||input.$mcuHandle>=handles.length)throw new Error('invalid_handle_arguments');return handles[input.$mcuHandle];}return Array.isArray(input)?input.map(item=>restore(item,depth+1)):Object.fromEntries(Object.entries(input).map(([key,item])=>[key,restore(item,depth+1)]));}return input;};
    arg=restore(arg);
    if(method==='jsonValue')return this;
    if(method==='getProperty')return this[arg];
    const callback=(0,eval)('('+source+')');
    const tools=(${rustDocumentTools.toString()})({rules:[]},{documentId:''});
    let target=this;
    if(plan){const nodes=(${rustLocatorNodes.toString()})(plan,tools);if(!all&&nodes.length!==1)throw new Error(nodes.length?'strict_mode_violation':'locator_not_found');target=all?nodes:nodes[0];}
    return typeof callback==='function'?(plan||method==='handleEvaluate'||method==='valueEvaluate'?callback(method==='valueEvaluate'?value:target,arg):callback(arg)):callback;
  }`;
  dispatched();
  if (jobs.size >= 100) throw new Refusal("evaluation_limit");
  const id = crypto.randomUUID();
  const job: Job = {
    client: context.client,
    task: context.task,
    tab: tabId,
    frame: runtime.frame.id,
    loader: runtime.frame.loaderId,
    timer: setTimeout(() => jobs.delete(id), 30000),
  };
  jobs.set(id, job);
  void (async (): Promise<Reply> => {
    const reply = await runtime.send("Runtime.callFunctionOn", {
      objectId: object,
      functionDeclaration: declaration,
      arguments: args,
      awaitPromise: true,
      returnByValue: params.asHandle !== true,
      objectGroup: `mcu:${context.client}`,
      userGesture: true,
    });
    if (!handle)
      await runtime
        .send("Runtime.releaseObject", { objectId: object })
        .catch(() => {});
    if (reply.exceptionDetails) throw new Refusal("evaluation_failed");
    const result = reply.result as Record<string, unknown>;
    if (params.asHandle === true)
      return { ok: true, data: { handle: await store(result) } };
    return {
      ok: true,
      data: {
        value: result.value,
        unserializableValue: result.unserializableValue,
      },
    };
  })().then(
    (result) => {
      job.result = result;
    },
    () => {
      job.error = "evaluation_failed";
    },
  );
  return { ok: true, data: { jobId: id } };
  async function ownerFrame(objectId: string) {
    const response = await runtime.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration:
        "function(){return this.nodeType===9?this:this.ownerDocument}",
      returnByValue: false,
    });
    const documentId = (response.result as { objectId?: string })?.objectId;
    if (!documentId) throw new Refusal("not_dom_node");
    let backend: number;
    try {
      backend = (
        (await runtime.send("DOM.describeNode", { objectId: documentId }))
          .node as { backendNodeId: number }
      ).backendNodeId;
    } finally {
      await runtime
        .send("Runtime.releaseObject", { objectId: documentId })
        .catch(() => {});
    }
    const nodes = [runtime.tree];
    let examined = 0;
    while (nodes.length) {
      const current = nodes.pop();
      if (!current) break;
      if (++examined > 100) throw new Refusal("frame_limit");
      nodes.push(...(current.childFrames ?? []));
      const candidate =
        current.frame.id === runtime.frame.id
          ? runtime
          : current.frame.id === runtime.tree.frame.id
            ? await runtime.main()
            : await runtime.child(current.frame.id);
      const remote = await candidate.send("Runtime.evaluate", {
        expression: "document",
        contextId: candidate.world.context,
      });
      const id = (remote.result as { objectId?: string })?.objectId;
      if (!id) continue;
      try {
        const described = await candidate.send("DOM.describeNode", {
          objectId: id,
        });
        if (
          (described.node as { backendNodeId: number }).backendNodeId ===
          backend
        )
          return candidate.frame;
      } finally {
        await candidate
          .send("Runtime.releaseObject", { objectId: id })
          .catch(() => {});
      }
    }
    throw new Refusal("stale_handle");
  }
  async function store(value: Record<string, unknown>) {
    if (!value.objectId)
      return {
        value: value.value,
        unserializableValue: value.unserializableValue,
      };
    if (
      [...handles.values()].filter((handle) => handle.client === context.client)
        .length >= 100
    )
      throw new Refusal("handle_limit");
    const owner =
      value.subtype === "node"
        ? await ownerFrame(String(value.objectId))
        : runtime.frame;
    const id = crypto.randomUUID();
    handles.set(id, {
      client: context.client,
      task: context.task,
      tab: tabId,
      frame: owner.id,
      loader: owner.loaderId,
      objectId: String(value.objectId),
      send: runtime.send,
    });
    return {
      id,
      frame:
        owner.id === runtime.tree.frame.id
          ? []
          : [{ id: owner.id, deep: true }],
      loaderId: owner.loaderId,
      type: value.type,
      subtype: value.subtype,
      description: String(value.description ?? "").slice(0, 500),
    };
  }
}
