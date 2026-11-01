// VM E2E raw-engine sessions. Each connection is made by this actual process; the engine obtains
// its owner PID and birth from the kernel peer. No caller-supplied ownership fields are sent.
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";

type Phase = "workspace" | "pid" | "bundle";
type Reply = {
  id: string;
  ok: boolean;
  error?: unknown;
  data?: {
    method?: string;
    data?: { entries?: { pid?: number }[]; diagnostic?: unknown };
  };
};
export type InventorySessionLifecycle = {
  sessionId: string;
  enrollment: "not_attempted" | "unconfirmed" | "refused" | "acknowledged";
  enrolledAtMs?: number;
  disconnect: "not_attempted" | "unconfirmed" | "acknowledged";
  disconnectRequestedAtMs?: number;
  disconnectAcknowledgedAtMs?: number;
};
export class InventorySessionFailure extends AggregateError {
  constructor(
    errors: unknown[],
    message: string,
    readonly ownershipUncertain: boolean,
  ) {
    super(errors, message);
    this.name = "InventorySessionFailure";
  }
}
export function inventorySessionOwnershipUncertain(error: unknown): boolean {
  return error instanceof InventorySessionFailure && error.ownershipUncertain;
}
export type InventoryReply = Reply & {
  sessionLifecycle?: InventorySessionLifecycle;
};
export type InventorySession = {
  query(
    pid: number,
    bundleId: string,
    holdMs?: number,
    phase?: Phase,
    timeoutMs?: number,
  ): Promise<InventoryReply>;
};

function engineSocket(): string {
  const worker = process.env.MACOS_COMPUTER_USE_SOCKET_PATH;
  const socket =
    process.env.MACOS_COMPUTER_USE_ENGINE_SOCKET ??
    (worker ? `${worker}.engine` : undefined);
  if (!socket)
    throw new Error(
      "private engine socket is unavailable for the VM diagnostic",
    );
  return socket;
}

function request(
  socketPath: string,
  sessionId: string,
  method: object,
  timeoutMs: number,
  onDispatch?: () => void,
): Promise<Reply> {
  const requestId = randomUUID();
  return new Promise((resolveReply, reject) => {
    const connection = createConnection(socketPath);
    let text = "",
      size = 0,
      settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, reply?: Reply) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      connection.destroy();
      if (error) reject(error);
      else if (reply) resolveReply(reply);
      else reject(new Error("engine session request returned no reply"));
    };
    // The separate connect deadline is bounded; the request deadline starts only once connected.
    timer = setTimeout(
      () => finish(new Error("engine session connection deadline")),
      5_000,
    );
    connection.setEncoding("utf8");
    connection.once("error", (error) => finish(error));
    connection.once("close", () =>
      finish(new Error("engine session closed before a complete reply")),
    );
    connection.once("connect", () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(
        () => finish(new Error("engine session request deadline")),
        timeoutMs + 2_000,
      );
      onDispatch?.();
      connection.write(
        `${JSON.stringify({
          op: "call",
          id: requestId,
          trace: { traceId: randomUUID(), spanId: randomUUID() },
          timeout_ms: timeoutMs,
          session_id: sessionId,
          request: method,
        })}\n`,
      );
    });
    connection.on("data", (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > 12_000_000) {
        finish(new Error("engine session reply exceeded bound"));
        return;
      }
      text += chunk;
      const newline = text.indexOf("\n");
      if (newline < 0) return;
      try {
        const reply = JSON.parse(text.slice(0, newline)) as Reply;
        if (reply.id !== requestId || typeof reply.ok !== "boolean") {
          finish(new Error("engine session reply identity is invalid"));
          return;
        }
        finish(undefined, reply);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

/** Enroll first, run once, then request bounded disconnect on every attempted enrollment. */
export async function withInventorySessions<T>(
  count: number,
  run: (sessions: InventorySession[]) => Promise<T>,
): Promise<{ value: T; lifecycle: InventorySessionLifecycle[] }> {
  if (!Number.isSafeInteger(count) || count < 1 || count > 3)
    throw new Error("invalid inventory session count");
  const socket = engineSocket();
  const lifecycle: InventorySessionLifecycle[] = [];
  const sessions: InventorySession[] = [];
  let primary: unknown;
  let completed = false;
  let value!: T;
  const cleanupFailures: unknown[] = [];
  try {
    for (let index = 0; index < count; index++) {
      const entry: InventorySessionLifecycle = {
        sessionId: `app-inventory-${randomUUID()}`,
        enrollment: "not_attempted",
        disconnect: "not_attempted",
      };
      lifecycle.push(entry);
      // Push before sending: lost enrollment replies still get a cleanup attempt in finally.
      const admission: { dispatchedAt?: number; responseObserved: boolean } = {
        responseObserved: false,
      };
      try {
        const enrolled = await request(
          socket,
          entry.sessionId,
          { method: "session_connected" },
          5_000,
          () => {
            entry.enrollment = "unconfirmed";
            admission.dispatchedAt = Date.now();
          },
        );
        admission.responseObserved = true;
        if (!enrolled.ok) {
          entry.enrollment = "refused";
          throw new Error(
            `inventory session enrollment failed: ${(JSON.stringify(enrolled.error) ?? "unknown").slice(0, 2_000)}`,
          );
        }
        if (enrolled.data?.method !== "session_connected")
          throw new Error(
            "inventory session enrollment reply method is invalid",
          );
      } catch (error) {
        // An absent reply may still represent an in-flight registration. Wait at most the
        // remaining server request deadline before one cleanup attempt; keep the result unknown.
        if (
          !admission.responseObserved &&
          admission.dispatchedAt !== undefined
        ) {
          const remaining = admission.dispatchedAt + 5_250 - Date.now();
          if (remaining > 0)
            await new Promise((done) => setTimeout(done, remaining));
        }
        throw error;
      }
      entry.enrollment = "acknowledged";
      entry.enrolledAtMs = Date.now();
      sessions.push({
        query(pid, bundleId, holdMs = 0, phase, timeoutMs = 12_000) {
          if (
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 1 ||
            timeoutMs > 12_000
          )
            throw new Error("invalid inventory request deadline");
          return request(
            socket,
            entry.sessionId,
            {
              method: "application_inventory",
              probe: {
                pid,
                bundleId,
                holdMs,
                ...(phase ? { exceptionPhase: phase } : {}),
              },
            },
            timeoutMs,
          );
        },
      });
    }
    value = await run(sessions);
    completed = true;
  } catch (error) {
    primary = error;
  } finally {
    const results = await Promise.allSettled(
      lifecycle.map(async (entry) => {
        entry.disconnect = "unconfirmed";
        entry.disconnectRequestedAtMs = Date.now();
        const reply = await request(
          socket,
          entry.sessionId,
          { method: "session_disconnected" },
          5_000,
        );
        if (!reply.ok || reply.data?.method !== "session_disconnected")
          throw new Error(
            `inventory session disconnect failed: ${(JSON.stringify(reply.error ?? reply.data) ?? "unknown").slice(0, 2_000)}`,
          );
        // The engine acknowledges the request; its cleanup can continue asynchronously.
        entry.disconnect = "acknowledged";
        entry.disconnectAcknowledgedAtMs = Date.now();
      }),
    );
    cleanupFailures.push(
      ...results
        .filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        )
        .map((result) => result.reason),
    );
  }
  if (!completed || cleanupFailures.length) {
    const errors =
      primary === undefined ? cleanupFailures : [primary, ...cleanupFailures];
    const causes = errors.map((error) => String(error).slice(0, 2_000));
    const ownershipUncertain =
      cleanupFailures.length > 0 ||
      lifecycle.some((entry) => entry.enrollment === "unconfirmed") ||
      inventorySessionOwnershipUncertain(primary);
    throw new InventorySessionFailure(
      errors,
      `inventory session incomplete: ${JSON.stringify({ lifecycle, causes })}`,
      ownershipUncertain,
    );
  }
  return { value, lifecycle };
}

export async function engineInventoryProbe(
  pid: number,
  bundleId: string,
  holdMs = 0,
  phase?: Phase,
): Promise<InventoryReply> {
  const { value, lifecycle } = await withInventorySessions(1, ([session]) =>
    session.query(pid, bundleId, holdMs, phase),
  );
  return { ...value, sessionLifecycle: lifecycle[0] };
}
