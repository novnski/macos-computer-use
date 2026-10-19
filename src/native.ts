import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { activityArgs } from "./activity.js";
import { recordNative, timingScope, timingsEnabled } from "./timings.js";

type Reply = {
  id: number;
  ok: boolean;
  /** An interim line before the reply: the worker's progress for this request (protocol.md, item 7). */
  progress?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
};
type Transport = { input: Writable; close(graceful?: boolean): void };
/** Keep the gateway's transport deadlines outside the worker's own operation budget. */
export function nativeRequestTimeout(
  args: Record<string, unknown> = {},
): number {
  // Operators and the E2E suite (docs/features/worker-health.md, item 12); unset in normal use.
  const override = Number(process.env.MACOS_COMPUTER_USE_NATIVE_TIMEOUT_MS);
  if (Number.isFinite(override) && override > 0) return override;
  const milliseconds = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : 0;
  return Math.min(
    2 ** 31 - 1,
    Math.max(
      60000,
      milliseconds(args.durationMs) * Math.max(1, milliseconds(args.count)) +
        milliseconds(args.timeoutMs) +
        (args.foreground === "lease"
          ? milliseconds(args.leaseTimeoutMs ?? 15000)
          : 0) +
        30000,
    ),
  );
}
/**
 * Read at call time: modules that import this one before a caller sets MACOS_COMPUTER_USE_SOCKET_PATH
 * (for example a test choosing a private socket) must not fall back to the user's shared worker.
 */
export function workerSocket(): string {
  return resolve(
    process.env.MACOS_COMPUTER_USE_SOCKET_PATH ?? sharedWorkerSocket(),
  );
}
/** The user's own worker socket, shared by every client they run. */
export function sharedWorkerSocket(): string {
  return resolve(homedir(), "Library/Caches/macos-computer-use/control.sock");
}
/**
 * A test process (MACOS_COMPUTER_USE_E2E_TEST_GRANTS, set by e2e/test-worker.ts) never connects
 * to or launches the user's shared worker: a suite that forgot its private socket fails here
 * instead of starting a test worker on the user's control.sock (docs/FAILURE-CONTRACT.md).
 */
function refuseSharedSocketInTests(path: string): void {
  if (
    process.env.MACOS_COMPUTER_USE_E2E_TEST_GRANTS === "1" &&
    resolve(path) === sharedWorkerSocket()
  )
    throw new NativeError(
      "test_socket_required",
      "A test process must use a private worker socket (MACOS_COMPUTER_USE_SOCKET_PATH from e2e/socket-dir.ts), never the user's shared control.sock. Nothing was started.",
    );
}
/**
 * The worker bundle a client launches: an explicit override, the bundle this runtime is embedded
 * in (a release keeps the MCP runtime in Contents/Resources/mcp), ~/Applications, /Applications,
 * then this checkout's build.
 */
export function workerAppPath(): string {
  if (process.env.MACOS_COMPUTER_USE_APP_PATH)
    return process.env.MACOS_COMPUTER_USE_APP_PATH;
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const enclosing = root.match(/^(.*\.app)\/Contents\/Resources\/mcp$/)?.[1];
  const name = "macOS Computer Use Worker.app";
  return (
    [
      enclosing,
      resolve(homedir(), "Applications", name),
      resolve("/Applications", name),
    ].find((path): path is string => !!path && existsSync(path)) ??
    resolve(root, "build", name)
  );
}
/** The build ID recorded in a worker bundle, or undefined for a bundle without one. */
export async function bundleBuildId(app: string): Promise<string | undefined> {
  const plist = await readFile(
    resolve(app, "Contents/Info.plist"),
    "utf8",
  ).catch(() => "");
  return plist.match(
    /<key>MacOSComputerUseBuildID<\/key>\s*<string>([^<]+)<\/string>/,
  )?.[1];
}
/**
 * A launcher that crashed between creating the lock and recording its pid leaves an anonymous
 * lock. A live launcher writes its pid immediately, so one still anonymous after 5 s is abandoned.
 */
async function abandonedLock(lock: string): Promise<boolean> {
  const pid = Number(
    await readFile(resolve(lock, "pid"), "utf8").catch(() => "0"),
  );
  const created = (await stat(lock).catch(() => null))?.mtimeMs;
  return !(pid > 0) && created !== undefined && Date.now() - created > 5000;
}
/** One request to an already running worker; never launches one. */
export function queryWorker(
  method: string,
  path = workerSocket(),
  timeoutMs = 3000,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new NativeError("worker_timeout", "Worker did not answer"));
    }, timeoutMs);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ id: 1, method })}\n`),
    );
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.destroy();
      const reply = JSON.parse(buffer.slice(0, end)) as Reply;
      if (reply.ok && reply.result) resolvePromise(reply.result);
      else
        reject(
          new NativeError(
            reply.error?.code ?? "native_error",
            reply.error?.message ?? "Native request failed",
            reply.error?.details,
          ),
        );
    });
  });
}
/**
 * After a request timed out on a daemon (docs/features/worker-health.md, items 7 and 8): the
 * daemon answers `ping` on its reader thread, never the main thread, so a busy worker answers.
 * One that does not within 5 s is stopped or deadlocked: it is ended (SIGTERM, then SIGKILL after
 * 2 s) by the pid it records in its process lock, after checking that pid is this user's worker.
 * Resolves true when it ended one.
 */
export async function endUnresponsiveDaemon(path: string): Promise<boolean> {
  const answered = await queryWorker("ping", path, 5000).then(
    () => true,
    () => false,
  );
  if (answered) return false;
  // "<pid> <start in µs since 1970>": a process that reused the pid has another start time.
  const [pidText, startText] = (
    await readFile(`${path}.lock`, "utf8").catch(() => "")
  )
    .trim()
    .split(/\s+/);
  const pid = Number(pidText);
  const recordedStart = Number(startText) / 1e6;
  if (!(pid > 0) || pid === process.pid || !(recordedStart > 0)) return false;
  const owner = await promisify(execFile)("/bin/ps", [
    "-o",
    "uid=,etime=,comm=",
    "-p",
    String(pid),
  ]).then(
    ({ stdout }) => stdout.trim().split(/\s+/),
    () => [],
  );
  // etime is [[dd-]hh:]mm:ss since the process started.
  const [days, clock] = (owner[1] ?? "").includes("-")
    ? (owner[1] ?? "").split("-")
    : ["0", owner[1] ?? ""];
  const elapsed =
    Number(days) * 86400 +
    clock
      .split(":")
      .map(Number)
      .reduce((total, part) => total * 60 + part, 0);
  if (
    Number(owner[0]) !== process.getuid?.() ||
    basename(owner.slice(2).join(" ")) !== "macos-computer-use-worker" ||
    !Number.isFinite(elapsed) ||
    Math.abs(Date.now() / 1000 - elapsed - recordedStart) > 2
  )
    return false;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  process.stderr.write(
    `macos-computer-use: worker ${pid} did not answer for 5 s after a request timed out; ending it.\n`,
  );
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!alive()) break;
    process.kill(pid, signal);
    const deadline = Date.now() + 2000;
    while (alive() && Date.now() < deadline) await sleep(50);
  }
  return !alive();
}
/**
 * E2E suites set MACOS_COMPUTER_USE_E2E_TEST_GRANTS=1 (e2e/test-worker.ts). The worker honors the
 * flag only on a private transport and only for fixture bundle IDs (docs/features/consent.md).
 */
function testGrantFlag(): string[] {
  if (process.env.MACOS_COMPUTER_USE_E2E_TEST_GRANTS !== "1") return [];
  // A fixture `shortcuts` CLI for the structured actions suite (docs/features/structured-actions.md),
  // honored only by a test worker on a private transport.
  const shortcuts = process.env.MACOS_COMPUTER_USE_E2E_SHORTCUTS_CLI;
  return [
    "--e2e-test-grants",
    ...(shortcuts ? ["--e2e-shortcuts-cli", shortcuts] : []),
  ];
}
/**
 * MCP request cancellation for every native request made inside `run(signal, ...)`, through any
 * wrapper chain of NativeWorker subclasses (consent, waits, workflow recording).
 */
export const cancellationScope = new AsyncLocalStorage<AbortSignal>();

export class NativeError extends Error {
  constructor(
    public code: string,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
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
    const binary = resolve(app, "Contents/MacOS/macos-computer-use-worker");
    if (!existsSync(binary))
      throw new NativeError(
        "worker_missing",
        `Run bun run build first. Missing ${binary}`,
      );
    if (process.env.MACOS_COMPUTER_USE_WORKER_MODE === "stdio") {
      const child = spawn(
        binary,
        ["--stdio", ...testGrantFlag(), ...activityArgs()],
        {
          stdio: ["pipe", "pipe", "pipe"],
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
      return this.install(socket, socket, () => socket.destroy());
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
            return this.install(socket, socket, () => socket.destroy());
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
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try {
          const socket = await this.connect(path);
          return this.install(socket, socket, () => socket.destroy());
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
  private checkedBuild = false;
  /**
   * After an update the previous worker keeps running the old code. Restart it when it is idle;
   * otherwise keep using it (other clients are working) and say so once.
   */
  private async replaceOutdatedWorker(app: string, path: string) {
    if (this.checkedBuild) return;
    this.checkedBuild = true;
    const expected = await bundleBuildId(app);
    const running = await queryWorker("permissions", path).catch(
      () => undefined,
    );
    if (!expected || !running || running.buildId === expected) return;
    try {
      await queryWorker("shutdown_if_idle", path);
    } catch (error) {
      process.stderr.write(
        `macos-computer-use: running worker build ${running.buildId} differs from ${expected} at ${app} and is busy (${error instanceof Error ? error.message : error}); using it until it is idle.\n`,
      );
      return;
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const alive = await queryWorker("permissions", path).then(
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
