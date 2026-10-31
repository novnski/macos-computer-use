// A native cleanup ACK proves there are no owned commands left that can deliver input later.
// Receipts are kept in extension-session storage; page JavaScript cannot read lease tokens.
export type CleanupResource = Record<string, unknown>;
export type CleanupPacket = {
  cleanupId: string;
  taskId: string;
  resource: CleanupResource;
};
type Receipt = CleanupPacket & {
  type: "task_cleanup_done" | "task_cleanup_failed";
  code?: string;
};
type Work = {
  client?: string;
  tab?: number;
  tag: string;
  promise: Promise<unknown>;
};
type Hooks = {
  stop: (task: string) => void;
  clients: (task: string) => string[];
  tabs: (clients: string[]) => number[];
  cleanup: (task: string, clients: string[]) => Promise<void>;
  post: (packet: Record<string, unknown>) => void;
};
const storageKey = "mcuBrowserCleanupReceipts";
export function createBrowserQuiescence(hooks: Hooks) {
  const work = new Set<Work>(),
    receipts = new Map<string, Receipt>(),
    recovered = new Set<string>(),
    terminal = new Map<string, Promise<void>>(),
    complete = new Set<string>();
  let write = Promise.resolve(),
    counter = 0;
  const resourceKey = (value: CleanupResource) => {
    const lease = value.lease as
      | { resourceId?: unknown; leaseToken?: unknown }
      | undefined;
    if (
      typeof lease?.resourceId !== "string" ||
      typeof lease.leaseToken !== "string"
    )
      throw new Error("invalid_cleanup_resource");
    return `${lease.resourceId}:${lease.leaseToken}`;
  };
  const valid = (value: unknown): value is Receipt => {
    if (!value || typeof value !== "object") return false;
    const r = value as Receipt;
    try {
      return (
        ["task_cleanup_done", "task_cleanup_failed"].includes(r.type) &&
        typeof r.cleanupId === "string" &&
        /^[a-f0-9-]{36}$/i.test(r.cleanupId) &&
        typeof r.taskId === "string" &&
        r.taskId.length <= 128 &&
        !!resourceKey(r.resource) &&
        JSON.stringify(r).length <= 65536
      );
    } catch {
      return false;
    }
  };
  const loaded = chrome.storage.session.get(storageKey).then((values) => {
    const saved = values[storageKey];
    if (!Array.isArray(saved)) return;
    for (const value of saved.slice(-128))
      if (valid(value)) {
        const id = resourceKey(value.resource);
        receipts.set(id, value);
        if (value.type !== "task_cleanup_done") recovered.add(id);
      }
  });
  const save = async () => {
    await loaded;
    let values = [...receipts.values()];
    while (values.length > 128 || JSON.stringify(values).length > 128 * 1024) {
      const oldest = values.find((value) => value.type === "task_cleanup_done");
      if (!oldest) throw new Error("cleanup_receipt_capacity");
      receipts.delete(resourceKey(oldest.resource));
      values = [...receipts.values()];
    }
    const snapshot = values;
    write = write
      .catch(() => {})
      .then(() => chrome.storage.session.set({ [storageKey]: snapshot }));
    await write;
  };
  const track = <T>(
    owner: { client?: string; tab?: number; tag?: string },
    start: () => Promise<T>,
  ): Promise<T> => {
    const item: Work = {
      ...owner,
      tag: owner.tag ?? `work-${++counter}`,
      promise: Promise.resolve(),
    };
    const promise = Promise.resolve().then(start);
    item.promise = promise;
    work.add(item);
    return promise.then(
      (value) => {
        work.delete(item);
        return value;
      },
      (error) => {
        work.delete(item);
        throw error;
      },
    );
  };
  const drain = async (
    clients: string[],
    tabs: number[] = [],
    exclude?: string,
  ) => {
    for (;;) {
      const pending = [...work].filter(
        (item) =>
          item.tag !== exclude &&
          (item.client !== undefined
            ? clients.includes(item.client)
            : item.tab !== undefined && tabs.includes(item.tab)),
      );
      if (!pending.length) return;
      await Promise.allSettled(pending.map((item) => item.promise));
    }
  };
  const within = async <T>(promise: Promise<T>, ms: number): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("cleanup_not_quiescent")),
            ms,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const finish = async (packet: CleanupPacket): Promise<void> => {
    await loaded;
    const id = resourceKey(packet.resource),
      old = receipts.get(id);
    if (old?.type === "task_cleanup_done") {
      const reply: Receipt = { ...packet, type: "task_cleanup_done" };
      receipts.set(id, reply);
      await save();
      hooks.post(reply);
      return;
    }
    hooks.stop(packet.taskId);
    const pending: Receipt = {
      ...packet,
      type: "task_cleanup_failed",
      code: recovered.has(id)
        ? "cleanup_worker_epoch_lost"
        : "cleanup_in_progress",
    };
    receipts.set(id, pending);
    await save();
    if (recovered.has(id)) {
      hooks.post(pending);
      return;
    }
    let cleanup = terminal.get(packet.taskId);
    if (!cleanup) {
      const clients = hooks.clients(packet.taskId),
        tabs = hooks.tabs(clients);
      cleanup = (async () => {
        await drain(clients, tabs);
        await hooks.cleanup(packet.taskId, clients);
        await drain(clients, tabs);
      })();
      terminal.set(packet.taskId, cleanup);
      void cleanup.then(
        () => complete.add(packet.taskId),
        () => {},
      );
    }
    try {
      await within(cleanup, 5000);
      const reply: Receipt = { ...packet, type: "task_cleanup_done" };
      receipts.set(id, reply);
      await save();
      hooks.post(reply);
    } catch (error) {
      const reply: Receipt = {
        ...packet,
        type: "task_cleanup_failed",
        code:
          error instanceof Error && error.message === "cleanup_not_quiescent"
            ? "cleanup_not_quiescent"
            : "cleanup_failed",
      };
      receipts.set(id, reply);
      await save().catch(() => {});
      hooks.post(reply);
      if (reply.code === "cleanup_not_quiescent")
        void cleanup
          .then(
            async () => {
              const current = receipts.get(id);
              if (
                current?.cleanupId !== packet.cleanupId ||
                current.type !== "task_cleanup_failed" ||
                current.code !== "cleanup_not_quiescent" ||
                recovered.has(id)
              )
                return;
              const done: Receipt = { ...packet, type: "task_cleanup_done" };
              receipts.set(id, done);
              await save();
              hooks.post(done);
            },
            () => {},
          )
          .catch(() => {});
    }
  };
  return {
    track,
    drain,
    within,
    command: <T>(
      client: string,
      id: number | undefined,
      start: () => Promise<T>,
    ) => track({ client, tag: `command:${client}:${id ?? "none"}` }, start),
    cdp: <T>(
      client: string,
      tab: number | undefined,
      start: () => Promise<T>,
    ) => track({ client, tab }, start),
    tab: <T>(tab: number, start: () => Promise<T>) => track({ tab }, start),
    register: async (taskId: string, resource: CleanupResource) => {
      await loaded;
      const id = resourceKey(resource);
      if (receipts.get(id)?.type === "task_cleanup_done")
        throw new Error("resource_reused_after_cleanup");
      if (terminal.has(taskId) && !complete.has(taskId))
        throw new Error("resource_cleanup_pending");
      if (complete.has(taskId)) {
        terminal.delete(taskId);
        complete.delete(taskId);
      }
      receipts.set(id, {
        type: "task_cleanup_failed",
        cleanupId: crypto.randomUUID(),
        taskId,
        resource,
        code: "lease_active",
      });
      await save();
    },
    finish,
    receipts: async () => {
      await loaded;
      await write;
      return [...receipts.values()];
    },
    taskComplete: (task: string) => complete.has(task),
    pending: () => work.size,
  };
}
