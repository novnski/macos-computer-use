/** Independent object RPC. User code keeps handles; browser/native objects stay in the service. */
export type Target = { handle: number } | { result: number };
export type Wire =
  | null
  | boolean
  | number
  | string
  | { tag: "undefined" }
  | { tag: "bytes"; base64: string }
  | { tag: "regexp"; source: string; flags: string }
  | { tag: "date"; value: string }
  | { tag: "bigint"; value: string }
  | { tag: "array"; values: Wire[] }
  | { tag: "record"; values: Record<string, Wire> }
  | { tag: "callback"; id: number; source: string; execId: number }
  | {
      tag: "reference";
      target: Target;
      path: string[];
      callable?: boolean;
      metadata?: Record<string, Wire>;
    };
export type ServiceCall = {
  type: "service_call";
  id: number;
  execId: number;
  target: Target;
  path: string[];
  args: Wire[];
};
export type ServiceReply = {
  type: "service_result";
  id: number;
  execId: number;
  value?: Wire;
  error?: string;
};
export type CallbackCall = {
  type: "service_callback";
  id: number;
  callbackId: number;
  execId: number;
  args: Wire[];
};
export const expiredCell =
  "background_work_refused: the originating cell has ended. Await actions inside a running cell.";

/** Structured values deliberately use envelopes so user dictionaries cannot impersonate handles. */
export function pack(
  value: unknown,
  special: (
    value: object | ((...args: unknown[]) => unknown),
  ) => Wire | undefined,
  seen = new Set<object>(),
): Wire {
  if (value === undefined) return { tag: "undefined" };
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  )
    return value;
  if (typeof value === "bigint") return { tag: "bigint", value: String(value) };
  if (typeof value !== "object" && typeof value !== "function")
    throw new TypeError(
      `Cannot send ${typeof value} across the service boundary`,
    );
  const custom = special(value as object);
  if (custom) return custom;
  const kind = Object.prototype.toString.call(value);
  if (kind === "[object RegExp]")
    return {
      tag: "regexp",
      source: (value as RegExp).source,
      flags: (value as RegExp).flags,
    };
  if (kind === "[object Date]")
    return { tag: "date", value: (value as Date).toISOString() };
  if (ArrayBuffer.isView(value))
    return {
      tag: "bytes",
      base64: Buffer.from(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      ).toString("base64"),
    };
  if (kind === "[object ArrayBuffer]")
    return {
      tag: "bytes",
      base64: Buffer.from(value as ArrayBuffer).toString("base64"),
    };
  if (seen.has(value))
    throw new TypeError("Cyclic values cannot cross the service boundary");
  seen.add(value);
  try {
    if (Array.isArray(value))
      return { tag: "array", values: value.map((v) => pack(v, special, seen)) };
    return {
      tag: "record",
      values: Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, pack(v, special, seen)]),
      ),
    };
  } finally {
    seen.delete(value);
  }
}

export function unpack(
  value: Wire,
  special: (value: Extract<Wire, { tag: "reference" | "callback" }>) => unknown,
): unknown {
  if (value === null || typeof value !== "object") return value;
  switch (value.tag) {
    case "undefined":
      return undefined;
    case "bytes":
      return new Uint8Array(Buffer.from(value.base64, "base64"));
    case "regexp":
      return new RegExp(value.source, value.flags);
    case "date":
      return new Date(value.value);
    case "bigint":
      return BigInt(value.value);
    case "array":
      return value.values.map((v) => unpack(v, special));
    case "record":
      return Object.fromEntries(
        Object.entries(value.values).map(([k, v]) => [k, unpack(v, special)]),
      );
    default:
      return special(value);
  }
}

/**
 * The service sends a failure as "Name: message". Rebuilt with its own name, so the cell reports
 * "Error: app_not_running: …" rather than "Error: Error: app_not_running: …".
 */
function remoteError(text: string): Error {
  const match = /^([A-Za-z]*Error): ([\s\S]*)$/.exec(text);
  const error = new Error(match ? match[2] : text);
  if (match && match[1] !== "Error") error.name = match[1];
  return error;
}

export class ServiceClient {
  private sequence = 0;
  private closedThrough = 0;
  private handles = new Map<number, unknown>();
  private callbacks = new Map<
    number,
    { fn: (...args: unknown[]) => unknown; execId: number }
  >();
  private references = new WeakMap<
    object,
    Extract<Wire, { tag: "reference" }>
  >();
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private tasks = new Map<
    number,
    Set<{ settled: Promise<unknown>; observed: boolean; error?: Error }>
  >();
  readonly cua: unknown;
  constructor(
    private readonly send: (message: unknown) => void,
    private readonly current: () => number | undefined,
    private readonly run: <T>(id: number, fn: () => T) => T,
  ) {
    this.cua = this.reference({
      tag: "reference",
      target: { handle: 1 },
      path: [],
      metadata: { "computer.target": "mac" },
    });
  }
  encode(value: unknown): Wire {
    return pack(value, (value) => {
      const reference = this.references.get(value);
      if (reference) return reference;
      if (typeof value !== "function") return undefined;
      const execId = this.current();
      if (execId === undefined) throw new Error(expiredCell);
      const id = ++this.sequence;
      this.callbacks.set(id, {
        fn: value as (...args: unknown[]) => unknown,
        execId,
      });
      return {
        tag: "callback",
        id,
        execId,
        source: Function.prototype.toString.call(value),
      };
    });
  }
  decode(value: Wire): unknown {
    return unpack(value, (value) => {
      if (value.tag !== "reference")
        throw new Error("Unexpected service callback value");
      return this.reference(value);
    });
  }
  track<T>(operation: () => Promise<T>) {
    const execId = this.current();
    if (execId === undefined || execId <= this.closedThrough)
      throw new Error(expiredCell);
    const promise = operation();
    const task: {
      settled: Promise<unknown>;
      observed: boolean;
      error?: Error;
    } = { settled: Promise.resolve(), observed: false };
    task.settled = promise.catch((error) => {
      task.error = error instanceof Error ? error : new Error(String(error));
    });
    const tasks = this.tasks.get(execId) ?? new Set();
    this.tasks.set(execId, tasks);
    tasks.add(task);
    return {
      // biome-ignore lint/suspicious/noThenProperty: This intentional thenable records whether a rejection was observed.
      then: <R = T, E = never>(
        fulfilled?: ((value: T) => R | PromiseLike<R>) | null,
        rejected?: ((error: unknown) => E | PromiseLike<E>) | null,
      ) => {
        task.observed = true;
        return promise.then(fulfilled, rejected);
      },
      catch: <R = never>(
        rejected?: ((error: unknown) => R | PromiseLike<R>) | null,
      ) => {
        task.observed = true;
        return promise.catch(rejected);
      },
      finally: (callback?: (() => void) | null) => {
        task.observed = true;
        return promise.finally(callback);
      },
    };
  }
  private reference(
    reference: Extract<Wire, { tag: "reference" }>,
    completion?: { promise: Promise<unknown>; observe: () => void },
  ): unknown {
    const handleId =
      !completion && !reference.path.length && "handle" in reference.target
        ? reference.target.handle
        : undefined;
    if (handleId !== undefined && this.handles.has(handleId))
      return this.handles.get(handleId);
    const proxy = new Proxy(
      reference.path.length || reference.callable ? () => {} : {},
      {
        get: (_object, key) => {
          if (key === "then" || key === "catch" || key === "finally") {
            if (!completion) return undefined;
            return (...args: unknown[]) => {
              completion.observe();
              const fn = completion.promise[key] as (
                ...args: unknown[]
              ) => unknown;
              return fn.apply(completion.promise, args);
            };
          }
          if (key === Symbol.toStringTag) return "ComputerUseHandle";
          if (key === "toJSON") return undefined;
          if (typeof key !== "string") return undefined;
          const path = [...reference.path, key];
          const methodValue = reference.metadata?.[`call:${path.join(".")}`];
          if (methodValue !== undefined)
            return () => {
              const execId = this.current();
              if (execId === undefined || execId <= this.closedThrough)
                throw new Error(expiredCell);
              return this.decode(methodValue);
            };
          const metadata = reference.metadata?.[path.join(".")];
          if (metadata !== undefined) return this.decode(metadata);
          return this.reference({ ...reference, path }, completion);
        },
        apply: (_object, _this, args) => {
          completion?.observe();
          return this.call(reference.target, reference.path, args);
        },
        set: () => {
          throw new Error("Service handles are read-only; call their methods");
        },
      },
    );
    this.references.set(proxy, reference);
    if (handleId !== undefined) this.handles.set(handleId, proxy);
    return proxy;
  }
  private call(target: Target, path: string[], args: unknown[]) {
    const execId = this.current();
    if (execId === undefined || execId <= this.closedThrough)
      throw new Error(expiredCell);
    const id = ++this.sequence;
    const encoded = args.map((arg) => this.encode(arg));
    const promise = new Promise<unknown>((resolve, reject) =>
      this.pending.set(id, { resolve, reject }),
    );
    const task: {
      settled: Promise<unknown>;
      observed: boolean;
      error?: Error;
    } = { observed: false, settled: Promise.resolve() };
    task.settled = promise.catch((error) => {
      task.error = error instanceof Error ? error : new Error(String(error));
    });
    const tasks = this.tasks.get(execId) ?? new Set();
    this.tasks.set(execId, tasks);
    tasks.add(task);
    this.send({
      type: "service_call",
      id,
      execId,
      target,
      path,
      args: encoded,
    } satisfies ServiceCall);
    return this.reference(
      { tag: "reference", target: { result: id }, path: [] },
      {
        promise,
        observe: () => {
          task.observed = true;
        },
      },
    );
  }
  receive(message: ServiceReply) {
    const item = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.error) item?.reject(remoteError(message.error));
    else
      item?.resolve(
        this.decode(
          message.value === undefined ? { tag: "undefined" } : message.value,
        ),
      );
  }
  async callback(message: CallbackCall) {
    const entry = this.callbacks.get(message.callbackId);
    try {
      if (
        !entry ||
        entry.execId !== message.execId ||
        !Number.isInteger(message.execId)
      )
        throw new Error(expiredCell);
      const value = await this.run(entry.execId, () =>
        entry.fn(...message.args.map((arg) => this.decode(arg))),
      );
      this.send({
        type: "service_callback_result",
        id: message.id,
        execId: message.execId,
        value: this.encode(value),
      });
    } catch (error) {
      this.send({
        type: "service_callback_result",
        id: message.id,
        execId: message.execId,
        error: String(error),
      });
    }
  }
  async drain(execId: number): Promise<Error | undefined> {
    let first: Error | undefined;
    const tasks = this.tasks.get(execId);
    while (tasks?.size) {
      const batch = [...tasks];
      tasks.clear();
      await Promise.all(batch.map((task) => task.settled));
      first ??= batch.find((task) => !task.observed && task.error)?.error;
    }
    this.tasks.delete(execId);
    this.closedThrough = Math.max(this.closedThrough, execId);
    return first;
  }
}
