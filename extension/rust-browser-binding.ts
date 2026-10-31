import { mainRustDocument, type rustDocumentRuntime } from "./rust-browser-dom";
import { Refusal } from "./rust-browser-policy";
import type { BrowserContext, Reply } from "./rust-browser-types";
import { runtimeContexts } from "./surfaces";

type Runtime = Awaited<ReturnType<typeof rustDocumentRuntime>>;
type Binding = {
  client: string;
  task: string;
  tab: number;
  name: string;
  internal: string;
  script: string;
  runtime: Runtime;
};
const bindings = new Map<string, Binding>();
export async function disposeRustBindings(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [id, binding] of bindings)
    if (
      (filter.client === undefined || filter.client === binding.client) &&
      (filter.task === undefined || filter.task === binding.task) &&
      (filter.tabId === undefined || filter.tabId === binding.tab)
    ) {
      bindings.delete(id);
      await chrome.debugger
        .sendCommand(
          { tabId: binding.tab },
          "Page.removeScriptToEvaluateOnNewDocument",
          { identifier: binding.script },
        )
        .catch(() => {});
      await chrome.debugger
        .sendCommand({ tabId: binding.tab }, "Runtime.removeBinding", {
          name: binding.internal,
        })
        .catch(() => {});
      await chrome.debugger
        .sendCommand({ tabId: binding.tab }, "Runtime.evaluate", {
          expression: `delete globalThis[${JSON.stringify(binding.name)}]`,
        })
        .catch(() => {});
    }
}
export async function rustBrowserBinding(
  params: Record<string, unknown>,
  tabId: number,
  context: BrowserContext,
  runtime: Runtime,
  dispatched: () => void,
  checkUrl: (url: string) => void,
): Promise<Reply> {
  if (params.action === "resolve") {
    const binding = bindings.get(String(params.id));
    if (
      !binding ||
      binding.client !== context.client ||
      binding.task !== context.task ||
      binding.tab !== tabId
    )
      throw new Refusal("binding_not_owned");
    if (
      !Number.isInteger(params.contextId) ||
      !Number.isInteger(params.sequence)
    )
      throw new Refusal("invalid_input");
    const source = runtimeContexts(tabId).find(
      (value) => (value.context as { id?: number })?.id === params.contextId,
    );
    const frameId = (
      source?.context as { auxData?: { frameId?: string } } | undefined
    )?.auxData?.frameId;
    const frames = [runtime.tree];
    let destination: string | undefined;
    while (frames.length) {
      const current = frames.pop();
      if (current && current.frame.id === frameId)
        destination = current.frame.url;
      frames.push(...(current?.childFrames ?? []));
    }
    if (!destination) throw new Refusal("binding_context_unavailable");
    checkUrl(destination);
    dispatched();
    await runtime.send("Runtime.evaluate", {
      contextId: params.contextId,
      expression: `globalThis[${JSON.stringify(`${binding.internal}_settle`)}]?.(${JSON.stringify(params.sequence)},${JSON.stringify(params.value ?? null)},${JSON.stringify(params.error ?? null)})`,
      returnByValue: true,
    });
    return { ok: true, data: {} };
  }
  if (
    params.action !== "register" ||
    typeof params.name !== "string" ||
    !/^[$A-Z_a-z][$\w]{0,100}$/.test(params.name)
  )
    throw new Refusal("invalid_input");
  if (
    [...bindings.values()].some(
      (binding) => binding.tab === tabId && binding.name === params.name,
    )
  )
    throw new Refusal("binding_already_exists");
  if (bindings.size >= 100) throw new Refusal("binding_limit");
  const id = crypto.randomUUID(),
    internal = `__mcu_${id.replaceAll("-", "")}`;
  const source = `(()=>{const name=${JSON.stringify(params.name)},binding=${JSON.stringify(internal)},pending=new Map();let sequence=0;globalThis[binding+'_settle']=(id,value,error)=>{const task=pending.get(id);if(!task)return;pending.delete(id);error?task.reject(new Error(error)):task.resolve(value);};Object.defineProperty(globalThis,name,{configurable:true,value:(...args)=>{if(pending.size>=100)return Promise.reject(new Error('binding_limit'));return new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});globalThis[binding](JSON.stringify({sequence:id,args}));});}});})()`;
  dispatched();
  await runtime.send("Runtime.addBinding", { name: internal });
  const script = await runtime.send("Page.addScriptToEvaluateOnNewDocument", {
    source,
  });
  try {
    const objectId = await mainRustDocument(runtime);
    try {
      const result = await runtime.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: "function(source){(0,eval)(source)}",
        arguments: [{ value: source }],
        returnByValue: true,
      });
      if (result.exceptionDetails) throw new Refusal("binding_install_failed");
    } finally {
      await runtime.send("Runtime.releaseObject", { objectId }).catch(() => {});
    }
    bindings.set(id, {
      client: context.client,
      task: context.task,
      tab: tabId,
      name: params.name,
      internal,
      script: String(script.identifier),
      runtime,
    });
    return { ok: true, data: { id, internal } };
  } catch (error) {
    await runtime
      .send("Runtime.removeBinding", { name: internal })
      .catch(() => {});
    await runtime
      .send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: script.identifier,
      })
      .catch(() => {});
    throw error;
  }
}
