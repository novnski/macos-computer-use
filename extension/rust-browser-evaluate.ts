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
  if (method === "dispose") {
    if (handle) {
      handles.delete(String(params.handleId));
      await handle.send("Runtime.releaseObject", { objectId: handle.objectId });
    }
    return { ok: true, data: {} };
  }
  // Page evaluation is intentionally treated as an action and cannot inspect password-bearing
  // documents through a parent node, closures or arbitrary user JavaScript.
  const privacy = await runtime.send("Runtime.evaluate", {
    expression: `!!document.querySelector('input[type=password],input[autocomplete=current-password],input[autocomplete=new-password]')`,
    contextId: runtime.world.context,
    returnByValue: true,
  });
  if ((privacy.result as { value?: boolean })?.value)
    throw new Refusal("secure_field");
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
        result[property.name] = store(property.value);
    return { ok: true, data: { properties: result } };
  }
  const object = handle?.objectId ?? (await mainRustDocument(runtime));
  const args: Record<string, unknown>[] = [
    { value: source ?? "" },
    { value: params.arg },
    { value: params.plan },
    { value: params.all === true },
    { value: method },
  ];
  const declaration = `function(source,arg,plan,all,method){
    if(method==='jsonValue')return this;
    if(method==='getProperty')return this[arg];
    const callback=(0,eval)('('+source+')');
    const tools=(${rustDocumentTools.toString()})({rules:[]},{documentId:''});
    let target=this;
    if(plan){const nodes=(${rustLocatorNodes.toString()})(plan,tools);if(!all&&nodes.length!==1)throw new Error(nodes.length?'strict_mode_violation':'locator_not_found');target=all?nodes:nodes[0];}
    return typeof callback==='function'?(plan||method==='handleEvaluate'?callback(target,arg):callback(arg)):callback;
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
      return { ok: true, data: { handle: store(result) } };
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
  function store(value: Record<string, unknown>) {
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
    const id = crypto.randomUUID();
    handles.set(id, {
      client: context.client,
      task: context.task,
      tab: tabId,
      frame: runtime.frame.id,
      loader: runtime.frame.loaderId,
      objectId: String(value.objectId),
      send: runtime.send,
    });
    return {
      id,
      type: value.type,
      subtype: value.subtype,
      description: String(value.description ?? "").slice(0, 500),
    };
  }
}
