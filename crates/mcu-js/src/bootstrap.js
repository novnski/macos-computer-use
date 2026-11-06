// This file runs inside QuickJS. All IO enters the explicit, cancellable Rust bridge.
(() => {
  const emit = globalThis.__mcuEmit;
  const emitGuide = globalThis.__mcuEmitGuide;
  const emitState = globalThis.__mcuEmitState;
  const emitObserved = globalThis.__mcuEmitObserved;
  const stageObservation = globalThis.__mcuStageObservation;
  const emitDiagnostic = globalThis.__mcuEmitDiagnostic;
  const bridge = globalThis.__mcuBridge;
  const binaryCapture = globalThis.__mcuCapture;
  const binaryImage = globalThis.__mcuEmitImage;
  const binaryNativeImage = globalThis.__mcuEmitNativeImage;
  const binaryNativeAccept = globalThis.__mcuAcceptNativeImage;
  const now = globalThis.__mcuNow;
  const rawUtility = globalThis.__mcuUtility;
  const rawStageUpload = globalThis.__mcuStageUpload;
  const runtimeInfo = globalThis.__mcuRuntimeInfo;
  const settle = Promise.resolve.bind(Promise);
  // Public Promise species/constructor hooks must not intercept private job chaining.
  class CellPromise extends Promise {}
  Object.defineProperty(CellPromise, Symbol.species, { value: CellPromise });
  Object.freeze(CellPromise.prototype);
  Object.freeze(CellPromise);
  const settlePrivate = Promise.resolve.bind(CellPromise);
  const then = uncurry(Promise.prototype.then);
  const apply = Reflect.apply;
  const ownKeys = Reflect.ownKeys;
  const descriptor = Object.getOwnPropertyDescriptor;
  const hasOwn = Object.hasOwn;
  const prototype = Object.getPrototypeOf;
  const objectPrototype = Object.prototype;
  const keys = Object.keys;
  const isArray = Array.isArray;
  const isView = ArrayBuffer.isView;
  const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;
  const viewLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), "byteLength").get;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const isFinite = Number.isFinite;
  const number = Number;
  const string = String;
  const stringCharCodeAt=uncurry(String.prototype.charCodeAt);
  const minimum = Math.min;
  const maximum = Math.max;
  const ErrorType = Error;
  const InputError = TypeError;
  const Seen = Set;
  const setAdd = uncurry(Set.prototype.add);
  const setDelete = uncurry(Set.prototype.delete);
  const mapSet = uncurry(Map.prototype.set);
  const mapDelete = uncurry(Map.prototype.delete);
  const mapClear = uncurry(Map.prototype.clear);
  const mapEntries = uncurry(Map.prototype.entries);
  const mapNext = uncurry(Object.getPrototypeOf(new Map().entries()).next);
  delete globalThis.__mcuEmit;
  delete globalThis.__mcuEmitGuide;
  delete globalThis.__mcuEmitState;
  delete globalThis.__mcuEmitObserved;
  delete globalThis.__mcuStageObservation;
  delete globalThis.__mcuEmitDiagnostic;
  delete globalThis.__mcuBridge;
  delete globalThis.__mcuCapture;
  delete globalThis.__mcuEmitImage;
  delete globalThis.__mcuEmitNativeImage;
  delete globalThis.__mcuAcceptNativeImage;
  delete globalThis.__mcuNow;
  delete globalThis.__mcuUtility;
  delete globalThis.__mcuStageUpload;
  delete globalThis.__mcuRuntimeInfo;
  // GC callbacks have no cell lifetime and can otherwise acquire a later cell's authority.
  delete globalThis.FinalizationRegistry;
  const prepare = hoistDeclarations;
  const timers = new Map();
  const ownedTasks = new Map();
  let nextOwnedTask = 0;
  let pendingOwnedTasks = 0;
  let nextTimer = 0;
  let active = false;
  let bootstrapDelivered=false,bootstrapInCell=false,documentationInCell=false,bootstrapOwed=false;
  let firstRuntimeCell=true;
  let epoch = 0;
  const guardCallback = callback => {
    if (typeof callback !== "function") throw new InputError("callback must be a function");
    const owner = epoch;
    return function(...args) {
      if (!active || owner !== epoch) throw new ErrorType("background_work_refused: callback belongs to an expired cell");
      return apply(callback, this, args);
    };
  };
  const utility = (method, args, input) => {
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    return rawUtility(method, stringify(args), input);
  };
  let backgroundErrors = 0;
  const format = (value, depth = 0, seen = new Seen()) => {
    if (typeof value === "string") return stringSlice(value, 0, 24577);
    if (typeof value === "function") return "[Function]";
    if (value === null || typeof value !== "object") return string(value);
    if (isView(value)) {
      try { return `[Binary view: ${apply(viewLength, value, [])} bytes]`; }
      catch { return "[Binary view]"; }
    }
    try { return `[ArrayBuffer: ${apply(bufferLength, value, [])} bytes]`; } catch {}
    if (setHas(seen, value)) return "[Circular]";
    if (depth >= 8) return isArray(value) ? "[Array]" : "[Object]";
    setAdd(seen, value);
    let parts = "";
    const names = keys(value);
    for (let index = 0; index < minimum(names.length, 200); index++) {
      const key = names[index];
      const property = descriptor(value, key);
      const item = property && hasOwn(property, "value")
        ? format(property.value, depth + 1, seen)
        : "[Getter]";
      parts += (index ? ", " : "") + (isArray(value) ? "" : `${key}: `) + item;
      if (parts.length > 24576) break;
    }
    setDelete(seen, value);
    return stringSlice(isArray(value) ? `[${parts}]` : `{ ${parts} }`, 0, 24577);
  };
  const utf8Length=text=>{
    let length=0;
    for(let index=0;index<text.length;index++){
      const value=stringCharCodeAt(text,index);
      if(value<0x80)length++;
      else if(value<0x800)length+=2;
      else if(value>=0xd800&&value<=0xdbff&&index+1<text.length&&stringCharCodeAt(text,index+1)>=0xdc00&&stringCharCodeAt(text,index+1)<=0xdfff){length+=4;index++;}
      else length+=3;
    }
    return length;
  };
  const write = (...values) => {
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    let text = "",sourceBytes=0;
    for (let index = 0; index < values.length; index++){
      const value=format(values[index]);
      sourceBytes+=(index?1:0)+utf8Length(typeof values[index]==='string'?values[index]:value);
      if(text.length<=24576)text+=(index?" ":"")+value;
    }
    emit(stringSlice(text, 0, 24577),undefined,sourceBytes);
  };
  write.state=value=>{if(!active)throw new ErrorType("background_work_refused: cell has ended");const text=format(value);return emitState(text,utf8Length(typeof value==='string'?value:text));};
  const writeObserved=value=>{if(!active)throw new ErrorType("background_work_refused: cell has ended");const text=format(value);return emitObserved(text,utf8Length(typeof value==='string'?value:text));};
  const publicationIdentity=nativePublicationIdentity();
  const stage=(observation,script,witness=-1,second=-1)=>{if(!active)throw new ErrorType("background_work_refused: cell has ended");const value=publicationIdentity(observation);if(value)stageObservation(value.id,value.pid,script,witness,second);};
  const error = value => {
    try {
      return value && typeof value === "object" && "message" in value
        ? stringSlice(`${value.name || "Error"}: ${value.message}`, 0, 4096)
        : stringSlice(`Uncaught ${format(value)}`, 0, 4096);
    } catch { return "Uncaught [unprintable exception]"; }
  };
  const background = value => {if(!active)throw new ErrorType("background_work_refused: cell has ended");backgroundErrors++;emitDiagnostic(`[background error] ${error(value)}`);};
  // Encode data descriptors directly: JSON hooks/getters must not hide invalid input or run
  // arbitrary serialization code. Bound traversal before recursion or bridge dispatch.
  const encode = (value, maxBytes = 1024 * 1024) => {
    let json = "";
    const seen = new Seen();
    const append = text => {
      if (json.length + text.length > maxBytes) throw new InputError("not JSON");
      json += text;
    };
    const visit = (item, depth) => {
      if (depth > 64) throw new InputError("not JSON");
      if (item === null || typeof item === "boolean" || typeof item === "string" ||
          typeof item === "number" && isFinite(item)) {
        append(stringify(item));
        return;
      }
      if (typeof item !== "object" || setHas(seen, item)) throw new InputError("not JSON");
      setAdd(seen, item);
      const array = isArray(item);
      if (!array && prototype(item) !== objectPrototype && prototype(item) !== null)
        throw new InputError("not JSON");
      const names = ownKeys(item);
      append(array ? "[" : "{");
      let count = 0;
      for (let index = 0; index < names.length; index++) {
        const key = names[index];
        const property = descriptor(item, key);
        if (!property?.enumerable) continue;
        if (typeof key !== "string" || !hasOwn(property, "value") ||
            array && key !== string(count)) throw new InputError("not JSON");
        if (count++) append(",");
        if (!array) { append(stringify(key)); append(":"); }
        visit(property.value, depth + 1);
      }
      // Sparse arrays would otherwise silently turn holes into null.
      if (array && count !== descriptor(item, "length").value) throw new InputError("not JSON");
      append(array ? "]" : "}");
      setDelete(seen, item);
    };
    visit(value, 0);
    return json;
  };
  const call = (method, args) => {
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    if (typeof method !== "string" || !method.length || method.length > 256)
      throw new InputError("invalid_input: binding method must be a nonempty string of at most 256 UTF-8 bytes");
    let json;
    // Consult only data descriptors; validating a budget cannot invoke application getters.
    const data = (object,key) => {
      if (!object || typeof object !== "object") return undefined;
      const property=descriptor(object,key);return property&&hasOwn(property,"value")?property.value:undefined;
    };
    try {
      const operation=data(args,"operation");
      const richClipboard=method==="browser.request"&&(operation==="clipboard_read_items"||operation==="clipboard_write_items")||
        method==="native.clipboard"&&(data(operation,"kind")==="read"||data(operation,"kind")==="write");
      json = encode(args,richClipboard?16*1024*1024:1024*1024);
    } catch {
      throw new InputError("invalid_input: binding arguments must be finite, acyclic JSON data without getters, at most 64 levels and within the method byte limit");
    }
    if(method!=="native.configuration"&&method!=="cua.help"&&method!=="cua.rewriteDocumentation")documentation();
    return parse(bridge(method, json));
  };
  const emitDocumentation = value => {
    if(!value||value.kind!=="documentation"||typeof value.text!=="string"||typeof value.topic!=="string"||typeof value.version!=="string")
      throw new ErrorType("documentation_invalid: expected a typed documentation record");
    if(!emitGuide(value.text,value.topic,value.version))
      throw new ErrorType("documentation_output_limit: request one topic or recovery page in a fresh cell");
    documentationInCell=true;
  };
  const documentation = () => {
    if(bootstrapDelivered||bootstrapInCell)return;
    // Probes get no initial automatic guide, but explicitly withheld documentation is owed.
    if(!bootstrapOwed&&call("native.configuration",{}).productionCompatibility!==true)return;
    emitDocumentation(call("cua.help",["bootstrap"]));
    bootstrapInCell=true;
  };
  const readState = (method, args) => {
    if (method === "cua.getState") native.documentation();
    const value = call(method, args);
    // The bridge validated JSON data descriptors before an options property is consulted.
    if (!args.length || descriptor(args[0], "emit")?.value !== false) write(stringify(value));
    return value;
  };
  const capture = args => {
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    return binaryCapture(encode(args));
  };
  const stageUpload=(args,value)=>{
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    if(value instanceof ArrayBuffer)value=new Uint8Array(value);
    if(!(value instanceof Uint8Array))throw new InputError("upload requires byte data");
    return rawStageUpload(encode(args),value);
  };
  const emitImage = (value, mime = "image/png") => {
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    // Plain byte objects are accepted without invoking user getters.
    if (value && typeof value === "object" && (prototype(value) === objectPrototype || prototype(value) === null)) {
      const imageKeys = ownKeys(value);
      for (let index = 0; index < imageKeys.length; index++) {
        const key = imageKeys[index];
        if (key !== "bytes" && key !== "mimeType") throw new InputError("unsupported image option");
      }
      const bytes = descriptor(value, "bytes");
      if (!bytes || !hasOwn(bytes, "value")) throw new InputError("image object requires byte data, not getters");
      const type = descriptor(value, "mimeType");
      if (type && !hasOwn(type, "value")) throw new InputError("mimeType must be data");
      mime = type ? type.value : mime;
      value = bytes.value;
    }
    if (typeof mime !== "string") throw new InputError("mimeType must be a string");
    // Capture the exact view range; Rust receives one rooted byte view, never user getters.
    if (isView(value) && !(value instanceof Uint8Array)) {
      if (value instanceof DataView) value = new Uint8Array(value.buffer,value.byteOffset,value.byteLength);
      else value = new Uint8Array(value.buffer,value.byteOffset,apply(viewLength,value,[]));
    }
    binaryImage(value, mime);
  };
  const emitNativeImage=(handle,commit)=>{if(!active)throw new ErrorType("background_work_refused: cell has ended");return binaryNativeImage(handle,commit);};
  const acceptNativeImage=handle=>{if(!active)throw new ErrorType("background_work_refused: cell has ended");binaryNativeAccept(handle);};
  const trackOwnedWork = (value,transform) => {
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    const settled=settlePrivate(value);
    const promise=transform?then(settled,transform):settled;
    const task={observed:false,failed:false,error:undefined};
    mapSet(ownedTasks,++nextOwnedTask,task);pendingOwnedTasks++;
    then(promise,()=>{pendingOwnedTasks--;},error=>{pendingOwnedTasks--;task.failed=true;task.error=error;});
    return {
      then(fulfilled,rejected) {task.observed=true;return then(promise,fulfilled,rejected);},
      catch(rejected) {task.observed=true;return then(promise,undefined,rejected);},
      finally(callback) {
        task.observed=true;
        if(typeof callback!=="function")return then(promise);
        return then(promise,value=>then(settlePrivate(callback()),()=>value),error=>then(settlePrivate(callback()),()=>{throw error;}));
      },
    };
  };
  const trackImage=value=>trackOwnedWork(value,item=>emitImage(item));
  const trackBrowserWork=value=>trackOwnedWork(value);
  const runtimeBytes = makeRuntimeBuffer(utility);
  const modules = makeRuntimeModules(utility,runtimeInfo,runtimeBytes,guardCallback,format);
  Object.assign(globalThis,runtimeBytes,{require:modules.require,process:modules.process,URL:modules.URL,URLSearchParams:modules.URLSearchParams});
  globalThis.performance = Object.freeze({now});
  const native = nativeBindings(call, encode, capture, emitImage, write, documentation, emitNativeImage, acceptNativeImage,stage,writeObserved,()=>epoch);
  const browsers = browserBindings(call, encode, capture, emitImage, write, guardCallback,stageUpload,trackBrowserWork);
  globalThis.cua = Object.freeze({
    ...native.services,
    computer: native.computer,
    call: async (method, args = {}) => native.rawCall(method, args),
    getApp: async(...args)=>native.getApp(...args),
    getActivity: native.getActivity,
    getBrowser: browsers.getBrowser,
    getTab: browsers.getTab,
    createBrowserTab: browsers.createBrowserTab,
    listBrowsers: browsers.listBrowsers,
    listTabs: browsers.listTabs,
    browsers: browsers.browsers,
    getState: async (...args) => readState("cua.getState", args),
    initialize: async (...args) => readState("cua.getState", args),
    listApps: async (...args) => readState("cua.listApps", args),
    help: async (...args) => {documentation();emitDocumentation(call("cua.help",args));},
    rewriteDocumentation: async (...args) => {documentation();emitDocumentation(call("cua.rewriteDocumentation",args));},
  });
  globalThis.nodeRepl = Object.freeze({
    cwd:runtimeInfo.cwd,homeDir:runtimeInfo.homeDir,tmpDir:runtimeInfo.tmpDir,
    env:Object.freeze(runtimeInfo.env),requestMeta:null,
    write(value,id) {
      if (!active) throw new ErrorType("background_work_refused: cell has ended");
      if (id !== undefined && (typeof id !== "string" || !id)) throw new InputError("Output item ID must be a nonempty string");
      const text=format(value);
      emit(text,id,utf8Length(typeof value==='string'?value:text));
    },
    emitImage: trackImage,
  });
  globalThis.console = Object.freeze(Object.fromEntries(
    ["log", "info", "warn", "error", "debug", "dir", "table", "trace"].map(key => [key, write]),
  ));
  const schedule = (callback, delay = 0, repeat = false, args = []) => {
    if (typeof callback !== "function") throw new InputError("timer callback must be a function");
    if (!active) throw new ErrorType("background_work_refused: cell has ended");
    const ms = minimum(2147483647, maximum(0, number(delay) || 0));
    const id = ++nextTimer;
    mapSet(timers, id, { callback, at: now() + ms, repeat, ms, args });
    return id;
  };
  globalThis.setTimeout = (callback, delay, ...args) => schedule(callback, delay, false, args);
  globalThis.setInterval = (callback, delay, ...args) => schedule(callback, delay, true, args);
  globalThis.setImmediate = (callback, ...args) => schedule(callback, 0, false, args);
  globalThis.clearTimeout = globalThis.clearInterval = globalThis.clearImmediate = id => mapDelete(timers, id);
  globalThis.queueMicrotask = callback => {
    if (typeof callback !== "function") throw new InputError("microtask callback must be a function");
    then(then(settlePrivate(), callback), undefined, background);
  };
  return {
    prepare, format, error, settle,
    resolveModule:modules.resolveModule,moduleSource:modules.moduleSource,requireModule:modules.require,
    begin(afterReset) { epoch++; active = true; backgroundErrors = 0;bootstrapInCell=false;documentationInCell=false;if(firstRuntimeCell){firstRuntimeCell=false;if(afterReset)documentation();} },
    finishCell(failed) {
      if(failed){if(documentationInCell){bootstrapDelivered=false;bootstrapOwed=true;}}
      else if(bootstrapInCell){bootstrapDelivered=true;bootstrapOwed=false;}
    },
    outputsPending() {return pendingOwnedTasks;},
    finishOutputs() {
      const iterator=mapEntries(ownedTasks);
      for(let entry=mapNext(iterator);!entry.done;entry=mapNext(iterator)) {
        const task=entry.value[1];if(task.failed&&!task.observed)background(task.error);
      }
      mapClear(ownedTasks);
    },
    failures() { return backgroundErrors; },
    end() { active = false; mapClear(timers); },
    poll() {
      const current = now();
      const iterator = mapEntries(timers);
      for (let entry = mapNext(iterator); !entry.done; entry = mapNext(iterator)) {
        const id = entry.value[0];
        const timer = entry.value[1];
        if (timer.at > current) continue;
        if (timer.repeat) timer.at = current + maximum(1, timer.ms);
        else mapDelete(timers, id);
        try {
          then(settlePrivate(apply(timer.callback, undefined, timer.args)), undefined, background);
        } catch (value) { background(value); }
      }
    },
  };
})()
