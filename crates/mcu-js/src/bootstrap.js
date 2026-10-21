// This file runs inside QuickJS. All IO enters the explicit, cancellable Rust bridge.
(() => {
  const emit = globalThis.__mcuEmit;
  const bridge = globalThis.__mcuBridge;
  const now = globalThis.__mcuNow;
  const settle = Promise.resolve.bind(Promise);
  delete globalThis.__mcuEmit;
  delete globalThis.__mcuBridge;
  delete globalThis.__mcuNow;
  // GC callbacks have no cell lifetime and can otherwise acquire a later cell's authority.
  delete globalThis.FinalizationRegistry;
  const prepare = hoistDeclarations;
  const timers = new Map();
  let nextTimer = 0;
  let active = false;
  let backgroundErrors = 0;
  const format = (value, depth = 0, seen = new Set()) => {
    if (typeof value === "string") return value.slice(0, 24577);
    if (value === null || typeof value !== "object") return String(value);
    if (seen.has(value)) return "[Circular]";
    if (depth >= 8) return Array.isArray(value) ? "[Array]" : "[Object]";
    seen.add(value);
    const parts = [];
    for (const key of Object.keys(value).slice(0, 200)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      const item = descriptor && "value" in descriptor
        ? format(descriptor.value, depth + 1, seen)
        : "[Getter]";
      parts.push((Array.isArray(value) ? "" : `${key}: `) + item);
      if (parts.join(", ").length > 24576) break;
    }
    seen.delete(value);
    return (Array.isArray(value) ? `[${parts.join(", ")}]` : `{ ${parts.join(", ")} }`).slice(0, 24577);
  };
  const write = (...values) => {
    if (!active) throw new Error("background_work_refused: cell has ended");
    emit(values.map(value => format(value)).join(" ").slice(0, 24577));
  };
  const error = value => {
    try {
      return value && typeof value === "object" && "message" in value
        ? `${value.name || "Error"}: ${value.message}`.slice(0, 4096)
        : `Uncaught ${format(value)}`.slice(0, 4096);
    } catch { return "Uncaught [unprintable exception]"; }
  };
  const background = value => { backgroundErrors++; write(`[background error] ${error(value)}`); };
  const call = (method, args) => {
    if (!active) throw new Error("background_work_refused: cell has ended");
    let json;
    try {
      json = JSON.stringify(args, (_key, value) => {
        if (["undefined", "function", "symbol", "bigint"].includes(typeof value) ||
            (typeof value === "number" && !Number.isFinite(value)))
          throw new TypeError("not JSON");
        return value;
      });
    } catch {
      throw new TypeError("invalid_input: binding arguments must be finite, acyclic JSON values");
    }
    return JSON.parse(bridge(method, json));
  };
  globalThis.cua = Object.freeze({
    call: async (method, args = {}) => call(method, args),
    getApp: async (...args) => call("cua.getApp", args),
    getBrowser: async (...args) => call("cua.getBrowser", args),
    getTab: async (...args) => call("cua.getTab", args),
    createBrowserTab: async (...args) => call("cua.createBrowserTab", args),
    getState: async (...args) => call("cua.getState", args),
    listApps: async (...args) => call("cua.listApps", args),
    rewriteDocumentation: async (...args) => call("cua.rewriteDocumentation", args),
  });
  globalThis.nodeRepl = Object.freeze({
    write,
    emitImage: async () => call("nodeRepl.emitImage", {}),
  });
  globalThis.console = Object.freeze(Object.fromEntries(
    ["log", "info", "warn", "error", "debug", "dir", "table", "trace"].map(key => [key, write]),
  ));
  const schedule = (callback, delay = 0, repeat = false, args = []) => {
    if (typeof callback !== "function") throw new TypeError("timer callback must be a function");
    if (!active) throw new Error("background_work_refused: cell has ended");
    const ms = Math.min(2147483647, Math.max(0, Number(delay) || 0));
    const id = ++nextTimer;
    timers.set(id, { callback, at: now() + ms, repeat, ms, args });
    return id;
  };
  globalThis.setTimeout = (callback, delay, ...args) => schedule(callback, delay, false, args);
  globalThis.setInterval = (callback, delay, ...args) => schedule(callback, delay, true, args);
  globalThis.setImmediate = (callback, ...args) => schedule(callback, 0, false, args);
  globalThis.clearTimeout = globalThis.clearInterval = globalThis.clearImmediate = id => timers.delete(id);
  globalThis.queueMicrotask = callback => {
    if (typeof callback !== "function") throw new TypeError("microtask callback must be a function");
    settle().then(callback).catch(background);
  };
  return {
    prepare, format, error, settle,
    begin() { active = true; backgroundErrors = 0; },
    failures() { return backgroundErrors; },
    end() { active = false; timers.clear(); },
    poll() {
      const current = now();
      for (const [id, timer] of timers) {
        if (timer.at > current) continue;
        if (timer.repeat) timer.at = current + Math.max(1, timer.ms);
        else timers.delete(id);
        try {
          settle(timer.callback(...timer.args)).catch(background);
        } catch (value) { background(value); }
      }
    },
  };
})()
