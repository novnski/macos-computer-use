import type { RustDocumentRuntime } from "./rust-browser-frame-types";
import { Refusal } from "./rust-browser-policy";
import type { Reply } from "./rust-browser-types";

const choosers = new Map<number, { client: string; task: string }>();
export async function disposeRustFileChoosers(filter: {
  client?: string;
  task?: string;
  tabId?: number;
}) {
  for (const [tabId, owner] of choosers)
    if (
      (filter.client === undefined || filter.client === owner.client) &&
      (filter.task === undefined || filter.task === owner.task) &&
      (filter.tabId === undefined || filter.tabId === tabId)
    ) {
      choosers.delete(tabId);
      await chrome.debugger
        .sendCommand({ tabId }, "Page.setInterceptFileChooserDialog", {
          enabled: false,
        })
        .catch(() => {});
    }
}
export async function rustFileChooser(
  params: Record<string, unknown>,
  runtime: RustDocumentRuntime,
  dispatched: () => void,
): Promise<Reply> {
  const { tabId, client, task } = runtime.owner;
  const previous = choosers.get(tabId);
  if (previous && previous.client !== client)
    throw new Refusal("file_chooser_busy");
  if (params.action === "cancel") {
    if (previous) await disposeRustFileChoosers({ tabId, client });
    return { ok: true, data: {} };
  }
  if (params.action !== "arm") throw new Refusal("invalid_input");
  dispatched();
  await runtime.send("Page.setInterceptFileChooserDialog", { enabled: true });
  choosers.set(tabId, { client, task });
  return { ok: true, data: {} };
}
export async function rustSetInputFiles(
  params: Record<string, unknown>,
  runtime: RustDocumentRuntime,
  ref: unknown,
  dispatched: () => void,
): Promise<Reply> {
  if (
    params.loaderId !== undefined &&
    params.loaderId !== runtime.frame.loaderId
  )
    throw new Refusal("stale_file_chooser");
  const args = Array.isArray(params.args) ? params.args : [],
    raw = args[0],
    files = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  if (files.length > 100) throw new Refusal("file_limit");
  let objectId: string | undefined,
    backendNodeId = params.backendNodeId;
  if (typeof ref === "string") {
    const checked = await runtime.run("inspect", { ref, method: "fileInput" });
    if (!checked.ok) return checked;
    const result = await runtime.send("Runtime.evaluate", {
      expression: `globalThis.__mcuRustDocument?.snapshots.get(${JSON.stringify(runtime.owner.task)})?.entries.get(${JSON.stringify(ref)})?.node`,
      contextId: runtime.world.context,
    });
    objectId = (result.result as { objectId?: string })?.objectId;
    if (!objectId) throw new Refusal("stale_ref");
  } else if (Number.isInteger(backendNodeId)) {
    const owner = choosers.get(runtime.owner.tabId);
    if (!owner || owner.client !== runtime.owner.client)
      throw new Refusal("file_chooser_not_owned");
    const result = await runtime.send("DOM.resolveNode", {
      backendNodeId,
      executionContextId: runtime.world.context,
    });
    objectId = (result.object as { objectId?: string })?.objectId;
    if (!objectId) throw new Refusal("stale_file_chooser");
  } else throw new Refusal("stale_ref");
  try {
    const node = await runtime.send("DOM.describeNode", { objectId });
    const info = node.node as {
      backendNodeId: number;
      nodeName: string;
      attributes?: string[];
    };
    const attributes = info.attributes ?? [];
    let inputType = "";
    for (let index = 0; index < attributes.length; index += 2)
      if (attributes[index] === "type") inputType = attributes[index + 1];
    if (info.nodeName !== "INPUT" || inputType.toLowerCase() !== "file")
      throw new Refusal("not_file_input");
    backendNodeId = info.backendNodeId;
    const validation = await runtime.send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration:
        "function(count){return {connected:this.isConnected,disabled:this.disabled,multiple:this.multiple,count};}",
      arguments: [{ value: files.length }],
      returnByValue: true,
    });
    const state = (
      validation.result as {
        value?: { connected: boolean; disabled: boolean; multiple: boolean };
      }
    )?.value;
    if (!state?.connected) throw new Refusal("stale_file_chooser");
    if (state.disabled) throw new Refusal("element_disabled");
    if (files.length > 1 && !state.multiple)
      throw new Refusal("file_input_single");
    // Chromium keeps the selection when DOM.setFileInputFiles gets an empty list, so a clear
    // takes the DataTransfer path below, which replaces this.files and fires input and change.
    if (files.length > 0 && files.every((value) => typeof value === "string")) {
      if (
        files.some(
          (value) =>
            !String(value).startsWith("/") ||
            String(value).includes("\0") ||
            String(value).length > 16384,
        )
      )
        throw new Refusal("file_path_requires_absolute");
      dispatched();
      await runtime.send("DOM.setFileInputFiles", { backendNodeId, files });
    } else {
      const metadata = files.map((value) =>
        typeof value === "string" ? { path: value } : value,
      ) as {
        path: string;
        name?: string;
        mimeType?: string;
        lastModified?: number;
      }[];
      if (
        metadata.some(
          (value) =>
            !value ||
            typeof value.path !== "string" ||
            !value.path.startsWith("/") ||
            value.path.includes("\0") ||
            value.path.length > 16384 ||
            (value.name !== undefined &&
              (typeof value.name !== "string" ||
                !value.name ||
                /[/\\\0]/.test(value.name))) ||
            (value.mimeType !== undefined &&
              typeof value.mimeType !== "string") ||
            (value.lastModified !== undefined &&
              !Number.isFinite(value.lastModified)),
        )
      )
        throw new Refusal("invalid_file_payload");
      let stagingId: string | undefined;
      try {
        const staged = await runtime.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration:
            "function(){const input=document.createElement('input');input.type='file';input.multiple=true;return input}",
          returnByValue: false,
        });
        stagingId = (staged.result as { objectId?: string })?.objectId;
        if (!stagingId) throw new Refusal("file_staging_failed");
        const temporary = await runtime.send("DOM.describeNode", {
          objectId: stagingId,
        });
        dispatched();
        await runtime.send("DOM.setFileInputFiles", {
          backendNodeId: (temporary.node as { backendNodeId: number })
            .backendNodeId,
          files: metadata.map((value) => value.path),
        });
        if (typeof ref === "string") {
          const current = await runtime.run("inspect", {
            ref,
            method: "fileInput",
          });
          if (!current.ok) return current;
        }
        const result = await runtime.send("Runtime.callFunctionOn", {
          objectId,
          functionDeclaration: `function(staging,metadata){if(!this.isConnected||this.type!=='file'||this.disabled)throw new Error('stale_file_chooser');if(!this.multiple&&metadata.length>1)throw new Error('file_input_single');if(staging.files.length!==metadata.length)throw new Error('file_staging_incomplete');const data=new DataTransfer();for(let index=0;index<metadata.length;index++){const original=staging.files[index],item=metadata[index];data.items.add(item.name!==undefined||item.mimeType!==undefined||item.lastModified!==undefined?new File([original],item.name??original.name,{type:item.mimeType??original.type,lastModified:item.lastModified??original.lastModified}):original);}this.files=data.files;this.dispatchEvent(new Event('input',{bubbles:true}));this.dispatchEvent(new Event('change',{bubbles:true}));}`,
          arguments: [{ objectId: stagingId }, { value: metadata }],
          returnByValue: true,
        });
        if (result.exceptionDetails) throw new Refusal("file_upload_failed");
      } finally {
        if (stagingId)
          await runtime
            .send("Runtime.releaseObject", { objectId: stagingId })
            .catch(() => {});
      }
    }
    return {
      ok: true,
      data: { delivery: "delivered_unverified", requiresObservation: true },
    };
  } finally {
    if (objectId)
      await runtime.send("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}
