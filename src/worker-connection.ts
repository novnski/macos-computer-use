// One connection to an already running worker, for the CLI and doctor. Unlike NativeWorker it never
// launches or restarts a worker, so a diagnostic cannot change what it reports on.
import { createConnection, type Socket } from "node:net";
import {
  NativeError,
  NativeWorker,
  queryWorker,
  workerSocket,
} from "./native.js";

type Reply = {
  id: number;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};

export class WorkerConnection {
  private buffer = "";
  private nextId = 0;
  private waiting?: {
    id: number;
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  private closed = false;
  private constructor(private socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      for (;;) {
        const end = this.buffer.indexOf("\n");
        if (end < 0) return;
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        const pending = this.waiting;
        if (!pending) continue;
        let reply: Reply;
        try {
          reply = JSON.parse(line);
        } catch {
          this.fail(
            new NativeError(
              "worker_protocol_error",
              "Invalid worker reply; an in-flight action may have completed",
            ),
          );
          return;
        }
        if (reply.id !== pending.id) continue;
        clearTimeout(pending.timer);
        this.waiting = undefined;
        if (reply.ok && reply.result) pending.resolve(reply.result);
        else
          pending.reject(
            new NativeError(
              reply.error?.code ?? "native_error",
              reply.error?.message ?? "Native request failed",
              reply.error?.details,
            ),
          );
      }
    });
    const lost = () =>
      this.fail(
        new NativeError(
          "worker_disconnected",
          "Worker connection closed. Observe before deciding what to do; never replay an uncertain action.",
        ),
      );
    socket.on("close", lost);
    socket.on("error", lost);
  }

  static connect(path = workerSocket()): Promise<WorkerConnection> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new NativeError("worker_timeout", "Worker did not accept"));
      }, 3000);
      socket.once("connect", () => {
        clearTimeout(timer);
        socket.removeListener("error", reject);
        resolve(new WorkerConnection(socket));
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private fail(error: Error) {
    const pending = this.waiting;
    this.waiting = undefined;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.close();
  }

  request(
    method: string,
    args: Record<string, unknown> = {},
    timeoutMs = 60000,
  ): Promise<Record<string, unknown>> {
    if (this.closed)
      return Promise.reject(
        new NativeError("worker_disconnected", "Worker connection closed"),
      );
    if (this.waiting) return Promise.reject(new Error("One request at a time"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(
        () =>
          this.fail(
            new NativeError(
              "worker_timeout",
              "Worker did not answer in time. A mutation's outcome is unknown; observe again and do not retry automatically.",
            ),
          ),
        timeoutMs,
      );
      this.waiting = { id, resolve, reject, timer };
      this.socket.write(`${JSON.stringify({ ...args, id, method })}\n`);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
  }
}

export type Reachability =
  | { reachable: true; launched: boolean; status: Record<string, unknown> }
  | { reachable: false; launched: boolean; code: string; message: string };

const unreachableCodes = ["ENOENT", "ECONNREFUSED", "ENOTSOCK", "EACCES"];

/**
 * Finds the running worker on the socket; with `launch`, starts the installed one the way an MCP
 * client does (LaunchServices, its own permission identity) and waits for it to answer.
 */
export async function reachWorker(launch: boolean): Promise<Reachability> {
  const first = await queryWorker("permissions").then(
    (status) => ({ status }),
    (error: NodeJS.ErrnoException & { code?: string }) => ({ error }),
  );
  if ("status" in first)
    return { reachable: true, launched: false, status: first.status };
  const code = first.error.code ?? "";
  if (!launch || !unreachableCodes.includes(code))
    return {
      reachable: false,
      launched: false,
      code: unreachableCodes.includes(code)
        ? "worker_not_running"
        : code || "worker_unreachable",
      message: `${first.error.message}${launch ? "" : " (not launched: --no-launch)"}`,
    };
  const worker = new NativeWorker();
  try {
    const status = await worker.request("permissions");
    return { reachable: true, launched: true, status };
  } catch (error) {
    return {
      reachable: false,
      launched: true,
      code: error instanceof NativeError ? error.code : "worker_start_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    worker.close();
  }
}
