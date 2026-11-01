import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  productLaunch,
  productRuntime,
} from "../scripts/product-entrypoints.js";
import { activityArgs } from "./activity.js";
import { NativeError } from "./native-error.js";
import {
  abandonedLock,
  bundleBuildId,
  endUnresponsiveDaemon,
  nativeRequestTimeout,
  queryWorker,
  queryWorkerStatus,
  type Reply,
  refuseSharedSocketInTests,
  stopWorkerInstance,
  type Transport,
  testGrantFlag,
  verifyRustDaemon,
  workerAppPath,
  workerSocket,
} from "./native-transport.js";
import { recordNative, timingScope, timingsEnabled } from "./timings.js";

export { NativeError } from "./native-error.js";
export {
  bundleBuildId,
  endUnresponsiveDaemon,
  nativeRequestTimeout,
  queryWorker,
  sharedWorkerSocket,
  workerAppPath,
  workerSocket,
} from "./native-transport.js";
/**
 * MCP request cancellation for every native request made inside `run(signal, ...)`, through any
 * wrapper chain of NativeWorker subclasses (consent, waits, workflow recording).
 */
export const cancellationScope = new AsyncLocalStorage<AbortSignal>();

export type ProgressSink = (value: Record<string, unknown>) => void;
/**
 * Requests that do not queue behind the connection's other requests: the worker runs a wait on its
 * own thread and answers other requests meanwhile (docs/features/waits.md items 30-39).
 */
const concurrentMethods = new Set(["wait"]);
type Pending = {
  resolve: (reply: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onProgress?: ProgressSink;
};
export class NativeWorker {
  /** The MCP client's clientInfo, sent with every request for timeline rows, cursor labels and notices. */
  clientInfo?: () => { name: string; version?: string } | undefined;
  /**
   * The progress sink of the tool call making a request, if its client asked for progress
   * (src/progress.ts). Read when a request is made, inside the call's async context.
   */
  progressSink?: () => ProgressSink | undefined;
  /** Methods whose worker handlers send progress lines when asked. */
  static readonly progressMethods = new Set(["batch", "read_text", "record"]);
  private transport?: Transport;
  private nextId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** Startups run one at a time, so concurrent first requests share one connection. */
  private starting: Promise<unknown> = Promise.resolve();
  /** A daemon check after a timeout (endUnresponsiveDaemon); the next connection waits for it. */
  private reaping: Promise<unknown> = Promise.resolve();
  private generation = 0;
  /** Requests in flight on the current connection; replies can arrive in any order. */
  private readonly pending = new Map<number, Pending>();
  private install(
    input: Writable,
    output: Readable,
    close: (graceful?: boolean) => void,
  ): Transport {
    const transport = { input, close };
    this.transport = transport;
    const lines = createInterface({ input: output });
    lines.on("line", (line) => {
      if (this.transport !== transport) return;
      try {
        const reply = JSON.parse(line) as Reply;
        const pending = this.pending.get(reply.id);
        if (reply.progress && pending) {
          pending.onProgress?.(reply.progress);
          return;
        }
        if (!pending) {
          this.abort(
            new NativeError("worker_protocol_error", "Unexpected native reply"),
          );
          return;
        }
        clearTimeout(pending.timer);
        this.pending.delete(reply.id);
        if (reply.ok && reply.result) pending.resolve(reply.result);
        else
          pending.reject(
            new NativeError(
              reply.error?.code ?? "native_error",
              reply.error?.message ?? "Native request failed",
              reply.error?.details,
            ),
          );
      } catch {
        this.abort(
          new NativeError(
            "worker_protocol_error",
            "Invalid native reply; an in-flight action may have completed",
          ),
        );
      }
    });
    output.on("error", (error) => {
      if (this.transport === transport) this.abort(error);
    });
    output.on("close", () => {
      lines.close();
      if (this.transport === transport)
        this.abort(
          new NativeError(
            "worker_disconnected",
            "Native connection closed. Observe before deciding what to do; never replay an uncertain action.",
          ),
        );
    });
    return transport;
  }
  private connect(path: string): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("connect", () => {
        socket.removeListener("error", reject);
        resolve(socket);
      });
      socket.once("error", reject);
    });
  }
  private async start(): Promise<Transport> {
    if (this.transport) return this.transport;
    const app = workerAppPath();
    const rust = productRuntime() === "rust";
    const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
    const launch = rust
      ? productLaunch(root, "cli", {
          ...process.env,
          MACOS_COMPUTER_USE_APP_PATH: app,
        })
      : undefined;
    const binary =
      launch?.command ??
      resolve(app, "Contents/MacOS/macos-computer-use-worker");
    if (!existsSync(binary))
      throw new NativeError(
        "worker_missing",
        `Run bun run build first. Missing ${binary}`,
      );
    if (process.env.MACOS_COMPUTER_USE_WORKER_MODE === "stdio") {
      const child = spawn(
        binary,
        rust
          ? ["worker-stdio"]
          : ["--stdio", ...testGrantFlag(), ...activityArgs()],
        {
          stdio: ["pipe", "pipe", "pipe"],
          ...(launch ? { env: launch.env } : {}),
        },
      );
      child.stderr.on("data", (chunk) => process.stderr.write(chunk));
      const transport = this.install(child.stdin, child.stdout, (graceful) => {
        if (!graceful) {
          child.kill("SIGKILL");
          return;
        }
        // Closing stdin lets the worker exit itself, which it delays (at most 5 minutes) while a
        // Screen Recording confirmation it raised is pending, so the user's answer is recorded.
        child.stdin.end();
        setTimeout(() => child.kill("SIGKILL"), 330000).unref();
      });
      child.on("error", (error) => {
        if (this.transport === transport) this.abort(error);
      });
      return transport;
    }
    const path = workerSocket();
    refuseSharedSocketInTests(path);
    await this.reaping;
    const directory = dirname(path);
    await this.replaceOutdatedWorker(app, path);
    try {
      const socket = await this.connect(path);
      return await this.daemonTransport(socket, rust, app);
    } catch (error) {
      if (
        !["ENOENT", "ECONNREFUSED"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const lock = resolve(directory, "launch-lock");
    let owner = false;
    try {
      await mkdir(lock, { mode: 0o700 });
      owner = true;
      await writeFile(resolve(lock, "pid"), String(process.pid), {
        mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(
        await readFile(resolve(lock, "pid"), "utf8").catch(() => "0"),
      );
      if (await abandonedLock(lock)) {
        await rm(lock, { recursive: true, force: true });
        return this.start();
      }
      if (pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (dead) {
          if ((dead as NodeJS.ErrnoException).code === "ESRCH") {
            await rm(lock, { recursive: true });
            return this.start();
          }
        }
      }
    }
    try {
      if (owner) {
        const metadata = await stat(path).catch(() => null);
        if (metadata) {
          if (!metadata.isSocket() || metadata.uid !== process.getuid?.())
            throw new NativeError(
              "socket_conflict",
              "Refusing to replace an unowned local socket path",
            );
          try {
            const socket = await this.connect(path);
            return await this.daemonTransport(socket, rust, app);
          } catch (error) {
            if (
              !["ENOENT", "ECONNREFUSED"].includes(
                (error as NodeJS.ErrnoException).code ?? "",
              )
            )
              throw error;
          }
          // NativeDaemon owns stale-socket cleanup under its process lock.
        }
        if (launch) {
          const daemon = spawn(binary, ["worker-daemon", path], {
            detached: true,
            stdio: "ignore",
            env: launch.env,
          });
          await new Promise<void>((resolve, reject) => {
            daemon.once("spawn", resolve);
            daemon.once("error", reject);
          });
          daemon.unref();
        } else {
          await promisify(execFile)("/usr/bin/open", [
            "-g",
            "-n",
            app,
            "--args",
            "--daemon",
            path,
            ...testGrantFlag(),
            ...activityArgs(),
          ]);
        }
      }
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try {
          const socket = await this.connect(path);
          return await this.daemonTransport(socket, rust, app);
        } catch {
          if (!owner && (await abandonedLock(lock))) {
            await rm(lock, { recursive: true, force: true });
            return this.start();
          }
          await sleep(100);
        }
      }
      throw new NativeError(
        "worker_start_failed",
        "The independent macOS Computer Use Worker app did not start. Launch it from the build folder and check macOS permissions.",
      );
    } finally {
      if (owner) await rm(lock, { recursive: true, force: true });
    }
  }
  private async daemonTransport(socket: Socket, rust: boolean, app: string) {
    if (rust) await verifyRustDaemon(socket, app);
    return this.install(socket, socket, () => socket.destroy());
  }
  private checkedBuild = false;
  /**
   * After an update, inspect the actual owner through the public lifecycle endpoint and stop only
   * that idle instance. A busy owner stays running; production readiness refuses new stale actions.
   */
  private async replaceOutdatedWorker(app: string, path: string) {
    if (this.checkedBuild) return;
    this.checkedBuild = true;
    const expected = await bundleBuildId(app);
    const rust = productRuntime() === "rust";
    const running = await (rust
      ? queryWorkerStatus(path)
      : queryWorker("permissions", path)
    ).catch(() => undefined);
    if (!expected || !running || running.buildId === expected) return;
    try {
      if (rust) {
        if (typeof running.instanceId !== "string")
          throw new Error("Lifecycle status omitted the owner instance");
        await stopWorkerInstance(path, running.instanceId);
      } else await queryWorker("shutdown_if_idle", path);
    } catch (error) {
      process.stderr.write(
        `macos-computer-use: running worker build ${running.buildId} differs from ${expected} at ${app} and could not stop while busy (${error instanceof Error ? error.message : error}); new calls remain blocked by product readiness.\n`,
      );
      return;
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const alive = await (rust
        ? queryWorkerStatus(path)
        : queryWorker("permissions", path)
      ).then(
        () => true,
        () => false,
      );
      if (!alive) return;
      await sleep(100);
    }
  }
  /**
   * Ends the connection. `cause` is the request whose timeout or cancellation ended it: it gets
   * `error`, and every other request in flight on the connection (a pending wait, say) a disconnect.
   */
  private abort(error: Error, graceful = false, cause?: number): void {
    // Requests already queued belong to the connection being ended, even if it is still
    // starting. They must never reconnect and dispatch after reset, cancellation or timeout.
    this.generation++;
    const transport = this.transport;
    this.transport = undefined;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(
        cause === undefined || id === cause
          ? error
          : new NativeError(
              "worker_disconnected",
              `Native connection closed because another request on it ended (${error instanceof NativeError ? error.code : error.message}). Observe before deciding what to do; never replay an uncertain action.`,
            ),
      );
    }
    this.pending.clear();
    transport?.close(graceful);
  }
  /** This generation's connection, started at most once at a time. */
  private connection(generation: number, cancelled: () => Error) {
    const started = this.starting.then(async () => {
      if (generation !== this.generation) throw cancelled();
      const transport = this.transport ?? (await this.start());
      if (generation !== this.generation) {
        // Startup may finish after close(). Dispose that unused transport without invalidating
        // fresh requests submitted after close() in the new generation.
        if (this.transport === transport) this.transport = undefined;
        transport.close();
        throw cancelled();
      }
      return transport;
    });
    this.starting = started.catch(() => {});
    return started;
  }
  /**
   * `signal` (MCP request cancellation): a request cancelled while queued is never sent; one
   * cancelled while running ends this connection, which the worker treats as a disconnect.
   */
  request(
    method: string,
    args: Record<string, unknown> = {},
    explicitSignal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    // A subclass override that forgets to forward the signal (WorkflowWorker did) must not lose
    // cancellation: the caller's scope carries it too (cancellationScope).
    const signal = explicitSignal ?? cancellationScope.getStore();
    // MACOS_COMPUTER_USE_TIMINGS=1: the calling tool's scope, captured now (replies arrive elsewhere).
    const timing = timingsEnabled ? timingScope.getStore() : undefined;
    const generation = this.generation;
    const onProgress = NativeWorker.progressMethods.has(method)
      ? this.progressSink?.()
      : undefined;
    const cancelled = () =>
      new NativeError(
        "server_closed",
        "Native request cancelled before dispatch because its connection ended. Observe before issuing new actions.",
      );
    const unsent = () =>
      new NativeError(
        "request_cancelled",
        "The request was cancelled before it was sent; nothing ran.",
      );
    const run = async () => {
      if (generation !== this.generation) throw cancelled();
      if (signal?.aborted) throw unsent();
      const transport = await this.connection(generation, cancelled);
      // A close in the microtask since the connection resolved must not leave this request
      // pending on a connection that no longer delivers replies.
      if (generation !== this.generation || this.transport !== transport)
        throw cancelled();
      if (signal?.aborted) throw unsent();
      return new Promise<Record<string, unknown>>(
        (outerResolve, outerReject) => {
          const id = ++this.nextId;
          const onAbort = () => {
            if (this.pending.has(id))
              this.abort(
                new NativeError(
                  "request_cancelled",
                  "The request was cancelled while it ran; the worker stops it at its next check. The step in progress has an unknown outcome: observe before acting and never replay.",
                ),
                false,
                id,
              );
          };
          signal?.addEventListener("abort", onAbort, { once: true });
          let sentAt = 0;
          const resolve = (value: Record<string, unknown>) => {
            signal?.removeEventListener("abort", onAbort);
            if (timing) {
              const { timings: worker, ...rest } = value;
              recordNative(timing, method, performance.now() - sentAt, worker);
              outerResolve(rest);
              return;
            }
            outerResolve(value);
          };
          const reject = (error: unknown) => {
            signal?.removeEventListener("abort", onAbort);
            outerReject(error);
          };
          const deadlineMs = nativeRequestTimeout(args);
          const timer = setTimeout(() => {
            this.abort(
              new NativeError(
                "worker_timeout",
                "Native request timed out. Mutation outcome is unknown; observe again and do not automatically retry.",
              ),
              false,
              id,
            );
            // A stdio worker ends with its connection; a daemon is checked.
            if (process.env.MACOS_COMPUTER_USE_WORKER_MODE !== "stdio") {
              const path = workerSocket();
              this.reaping = endUnresponsiveDaemon(path).catch(() => false);
            }
          }, deadlineMs);
          this.pending.set(id, { resolve, reject, timer, onProgress });
          const client = this.clientInfo?.();
          sentAt = performance.now();
          transport.input.write(
            `${JSON.stringify({ ...args, ...(client ? { activityClient: { name: client.name, version: client.version } } : {}), ...(onProgress ? { progress: true } : {}), ...(timing ? { timings: true } : {}), deadlineMs, id, method })}\n`,
            (error) => {
              if (error) this.abort(error);
            },
          );
        },
      );
    };
    if (concurrentMethods.has(method)) return run();
    const operation = this.queue.then(run);
    this.queue = operation.catch(() => {});
    return operation;
  }
  close() {
    // Idle: let a stdio worker exit itself (see install). Mid-request: stop it as before.
    this.abort(
      new NativeError("server_closed", "MCP server closed"),
      this.pending.size === 0,
    );
  }
}
