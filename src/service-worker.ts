import { AsyncLocalStorage } from "node:async_hooks";
import { originalPlaywrightObject } from "./browser.js";
import { createCua } from "./cua.js";
import {
  expiredCell,
  pack,
  type ServiceCall,
  type Target,
  unpack,
  type Wire,
} from "./service-rpc.js";

// This process owns the bindings. Evaluated Node code receives no Page, native client, or
// endpoint token objects. The MCP parent checks every message's originating cell as well.
const execution = new AsyncLocalStorage<number>();
let active: number | undefined;
let sequence = 0;
const native = new Map<
  number,
  {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }
>();
const callbacks = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>();
const callbackFunctions = new Map<
  number,
  (...args: unknown[]) => Promise<unknown>
>();
const objects = new Map<number, object>();
const identities = new WeakMap<object, number>();
const results = new Map<number, Promise<unknown>>();
const send = (message: unknown) => {
  if (process.connected) process.send?.(message);
};
const current = () =>
  execution.getStore() !== undefined && execution.getStore() === active;
function permit() {
  if (!current()) throw new Error(expiredCell);
}
function store(value: object): number {
  let id = identities.get(value);
  if (id !== undefined) return id;
  if (objects.size >= 20000)
    throw new Error("Service handle limit reached; reset the runtime");
  id = objects.size + 1;
  identities.set(value, id);
  objects.set(id, value);
  return id;
}
function encode(value: unknown): Wire {
  return pack(value, (item) => {
    const kind = Object.prototype.toString.call(item);
    if (
      Array.isArray(item) ||
      ArrayBuffer.isView(item) ||
      ["[object ArrayBuffer]", "[object RegExp]", "[object Date]"].includes(
        kind,
      )
    )
      return undefined;
    const plain =
      Object.getPrototypeOf(item) === Object.prototype ||
      Object.getPrototypeOf(item) === null;
    if (plain && !Object.values(item).some((v) => typeof v === "function"))
      return undefined;
    const metadata: Record<string, Wire> = {};
    for (const key of ["id", "browserId", "target", "type"]) {
      const v = Reflect.get(item, key);
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean"
      )
        metadata[key] = v;
    }
    const original = originalPlaywrightObject(item);
    const className = String(
      Object.getPrototypeOf(original)?.constructor?.name ?? "",
    ).replace(/^_+/, "");
    const synchronous: Record<string, string[]> = {
      Request: [
        "url",
        "method",
        "postData",
        "headers",
        "isNavigationRequest",
        "resourceType",
        "frame",
      ],
      Response: [
        "url",
        "status",
        "statusText",
        "headers",
        "ok",
        "fromServiceWorker",
        "request",
        "frame",
      ],
      ConsoleMessage: ["text", "type", "location", "args"],
      Dialog: ["type", "message", "defaultValue"],
      FileChooser: ["isMultiple"],
      Download: ["suggestedFilename", "url"],
      SavedDownload: ["suggestedFilename", "url"],
    };
    for (const key of synchronous[className] ?? []) {
      const member = Reflect.get(original, key);
      if (typeof member === "function") {
        try {
          metadata[`call:${key}`] = encode(Reflect.apply(member, original, []));
        } catch {
          /* Some request metadata is unavailable after a service worker detaches. */
        }
      }
    }
    return {
      tag: "reference",
      target: { handle: store(item) },
      path: [],
      callable: typeof item === "function",
      metadata,
    };
  });
}
async function targetValue(target: Target, path: string[]) {
  let value: unknown =
    "handle" in target
      ? objects.get(target.handle)
      : await results.get(target.result);
  if (value === undefined) throw new Error("Unknown or expired service handle");
  let owner: unknown;
  for (const key of path) {
    if (["constructor", "prototype", "__proto__"].includes(key))
      throw new Error("Service implementation internals are unavailable");
    owner = value;
    value = Reflect.get(Object(value), key, value);
  }
  return { value, owner };
}
const pageFunctions = new Set([
  "evaluate",
  "evaluateAll",
  "evaluateHandle",
  "waitForFunction",
  "addInitScript",
  "$eval",
  "$$eval",
]);
function decode(value: Wire, method = ""): unknown {
  return unpack(value, (item) => {
    if (item.tag === "reference")
      return targetValue(item.target, item.path).then((result) => result.value);
    // Playwright serializes these callbacks into the page. Never execute their source in here.
    if (pageFunctions.has(method)) {
      const pageCode = () => {
        throw new Error("Page callback cannot execute in the service process");
      };
      // Playwright's public evaluate API serializes String(fn). Preserve function semantics
      // without compiling or running user-supplied source in this process.
      Object.defineProperty(pageCode, "toString", { value: () => item.source });
      return pageCode;
    }
    let fn = callbackFunctions.get(item.id);
    if (!fn) {
      fn = async (...args: unknown[]) => {
        const id = ++sequence;
        return new Promise((resolve, reject) => {
          callbacks.set(id, { resolve, reject });
          send({
            type: "service_callback",
            id,
            callbackId: item.id,
            execId: item.execId,
            args: args.map(encode),
          });
        });
      };
      callbackFunctions.set(item.id, fn);
    }
    return fn;
  });
}
async function resolveValues(value: unknown): Promise<unknown> {
  const resolved = await value;
  if (Array.isArray(resolved)) return Promise.all(resolved.map(resolveValues));
  if (resolved && Object.getPrototypeOf(resolved) === Object.prototype)
    return Object.fromEntries(
      await Promise.all(
        Object.entries(resolved).map(async ([k, v]) => [
          k,
          await resolveValues(v),
        ]),
      ),
    );
  return resolved;
}
const cua = createCua(
  (method, args = {}) => {
    permit();
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      native.set(id, { resolve, reject });
      send({ type: "native", id, execId: execution.getStore(), method, args });
    });
  },
  (item) => {
    permit();
    send({ type: "service_output", execId: execution.getStore(), item });
  },
  {
    current,
    callback: (fn) => {
      const origin = execution.getStore();
      return (...args) =>
        execution.run(origin ?? -1, () => {
          try {
            const value = fn(...args);
            if (
              value &&
              typeof (value as Promise<unknown>).catch === "function"
            )
              return (value as Promise<unknown>).catch((error) =>
                send({
                  type: "service_output",
                  execId: origin,
                  item: {
                    type: "text",
                    text: `[background error] ${String(error)}`,
                  },
                }),
              );
            return value;
          } catch (error) {
            send({
              type: "service_output",
              execId: origin,
              item: {
                type: "text",
                text: `[background error] ${String(error)}`,
              },
            });
          }
        });
    },
  },
);
store(cua); // Root handle is always 1.
process.on(
  "message",
  (
    message:
      | ServiceCall
      | {
          type: string;
          id: number;
          execId?: number;
          ok?: boolean;
          result?: Record<string, unknown>;
          value?: Wire;
          error?: string;
        },
  ) => {
    if (message.type === "begin") {
      active = message.id;
      return;
    }
    if (message.type === "end") {
      if (active === message.id) active = undefined;
      return;
    }
    if (message.type === "native_result") {
      const packet = message as {
        id: number;
        ok?: boolean;
        result?: Record<string, unknown>;
        error?: string;
      };
      const pending = native.get(packet.id);
      native.delete(packet.id);
      if (packet.ok) pending?.resolve(packet.result ?? {});
      else pending?.reject(new Error(packet.error));
      return;
    }
    if (message.type === "service_callback_result") {
      const packet = message as { id: number; value?: Wire; error?: string };
      const pending = callbacks.get(packet.id);
      callbacks.delete(packet.id);
      if (packet.error) pending?.reject(new Error(packet.error));
      else
        pending?.resolve(
          decode(
            packet.value === undefined ? { tag: "undefined" } : packet.value,
          ),
        );
      return;
    }
    if (message.type !== "service_call") return;
    const call = message as ServiceCall;
    const work = execution.run(call.execId, async () => {
      permit();
      if (results.size >= 50000)
        throw new Error("Service request limit reached; reset the runtime");
      const { value, owner } = await targetValue(call.target, call.path);
      const method = call.path.at(-1) ?? "";
      const args = await Promise.all(
        call.args.map((arg) => resolveValues(decode(arg, method))),
      );
      permit();
      if (typeof value !== "function")
        throw new TypeError(
          `Service member ${call.path.join(".")} is not callable`,
        );
      return await Reflect.apply(value, owner, args);
    });
    results.set(call.id, work);
    void work
      .then((value) => {
        send({
          type: "service_result",
          id: call.id,
          execId: call.execId,
          value: encode(value),
        });
      })
      .catch((error) => {
        send({
          type: "service_result",
          id: call.id,
          execId: call.execId,
          error:
            error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error),
        });
      });
  },
);
process.on("disconnect", () => process.exit(0));
