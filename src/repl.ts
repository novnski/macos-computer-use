import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { taskId } from "./browser.js";
import type { Output } from "./cua.js";
import type { NativeWorker } from "./native.js";

export class CuaRepl {
  private child?: ChildProcess;
  private service?: ChildProcess;
  private nextId = 0;
  private afterReset = false;
  private lastError = "";
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private pending?: {
    id: number;
    resolve: (result: { content: Output[]; isError?: boolean }) => void;
    timer: ReturnType<typeof setTimeout>;
    deadline: number;
  };
  constructor(private readonly native: NativeWorker) {}
  private start(): ChildProcess {
    if (this.child) return this.child;
    const child = fork(
      fileURLToPath(new URL("./repl-worker.js", import.meta.url)),
      this.afterReset ? ["--after-reset"] : [],
      {
        // The server's own Node: a different PATH node may not support the REPL adapter. Bun
        // has no Node REPL, so a Bun-hosted server still runs the runtime on Node.
        execPath:
          process.env.MACOS_COMPUTER_USE_NODE_PATH ??
          (process.versions.bun ? "node" : process.execPath),
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: "en_US.UTF-8",
          TMPDIR: process.env.TMPDIR,
          MACOS_COMPUTER_USE_TASK_ID: taskId,
        },
      },
    );
    const service = fork(
      fileURLToPath(new URL("./service-worker.js", import.meta.url)),
      [],
      {
        execPath:
          process.env.MACOS_COMPUTER_USE_NODE_PATH ??
          (process.versions.bun ? "node" : process.execPath),
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: "en_US.UTF-8",
          TMPDIR: process.env.TMPDIR,
          MACOS_COMPUTER_USE_TASK_ID: taskId,
          MACOS_COMPUTER_USE_ARTIFACT_DIR:
            process.env.MACOS_COMPUTER_USE_ARTIFACT_DIR,
          // Browser features (docs/features/browser.md): the sensitive-site list override, the
          // isolated profile's browser, and the worker its native host must reach.
          MACOS_COMPUTER_USE_SENSITIVE_SITES:
            process.env.MACOS_COMPUTER_USE_SENSITIVE_SITES,
          MACOS_COMPUTER_USE_CHROME_FOR_TESTING:
            process.env.MACOS_COMPUTER_USE_CHROME_FOR_TESTING,
          MACOS_COMPUTER_USE_SOCKET_PATH:
            process.env.MACOS_COMPUTER_USE_SOCKET_PATH,
          MACOS_COMPUTER_USE_APP_PATH: process.env.MACOS_COMPUTER_USE_APP_PATH,
        },
      },
    );
    this.service = service;
    service.stdout?.on("data", (chunk) => process.stderr.write(chunk));
    service.stderr?.on("data", (chunk) => process.stderr.write(chunk));
    service.on(
      "message",
      (packet: {
        type: string;
        id: number;
        execId: number;
        method?: string;
        args?: Record<string, unknown>;
      }) => {
        if (this.service !== service) return;
        if (packet.type === "native" && packet.method) {
          if (this.pending?.id !== packet.execId) {
            service.send({
              type: "native_result",
              id: packet.id,
              ok: false,
              error: "background_work_refused: originating cell has ended",
            });
            return;
          }
          void this.native.request(packet.method, packet.args).then(
            (result) => {
              if (service.connected)
                service.send({
                  type: "native_result",
                  id: packet.id,
                  ok: true,
                  result,
                });
            },
            (error) => {
              if (service.connected)
                service.send({
                  type: "native_result",
                  id: packet.id,
                  ok: false,
                  error: `${error.code ?? "native_error"}: ${error.message}`,
                });
            },
          );
        } else if (
          (packet.type === "service_callback" ||
            this.pending?.id === packet.execId) &&
          child.connected
        )
          child.send(packet);
        else if (packet.type === "service_callback" && service.connected)
          service.send({
            type: "service_callback_result",
            id: packet.id,
            execId: packet.execId,
            error: "background_work_refused: originating cell has ended",
          });
      },
    );
    service.on("error", (error) =>
      this.stop(`Computer-use service error: ${error.message}`),
    );
    service.on("exit", () => {
      if (this.service === service)
        this.stop(
          "Computer-use service exited; in-flight action outcome is unknown. Observe before retrying.",
        );
    });
    this.child = child;
    this.afterReset = false;
    this.lastError = "";
    child.stdout?.on("data", (chunk) => process.stderr.write(chunk));
    child.stderr?.on("data", (chunk) => {
      process.stderr.write(chunk);
      const line = String(chunk)
        .trim()
        .split("\n")
        .find((text) => /Error/.test(text));
      if (line) this.lastError = line.slice(0, 300);
    });
    child.on(
      "message",
      (message: {
        type: string;
        id: number;
        method?: string;
        args?: Record<string, unknown>;
        content?: Output[];
        isError?: boolean;
      }) => {
        if (this.child !== child) return;
        if (
          message.type === "service_call" ||
          message.type === "service_callback_result"
        ) {
          const packet = message as typeof message & { execId: number };
          if (
            (message.type === "service_callback_result" ||
              this.pending?.id === packet.execId) &&
            service.connected
          )
            service.send(message);
          else if (child.connected)
            child.send({
              type: "service_result",
              id: message.id,
              execId: packet.execId,
              error: "background_work_refused: originating cell has ended",
            });
        } else if (
          message.type === "result" &&
          this.pending?.id === message.id
        ) {
          service.send({ type: "end", id: message.id });
          clearTimeout(this.pending.timer);
          this.pending.resolve({
            content: message.content ?? [],
            isError: message.isError,
          });
          this.pending = undefined;
        }
      },
    );
    child.on("error", (error) =>
      this.stop(`JavaScript runtime error: ${error.message}`),
    );
    child.on("exit", () => {
      if (this.child === child)
        this.stop(
          `JavaScript runtime exited${this.lastError ? ` (${this.lastError})` : ""}; any in-flight action may have completed. Observe before retrying.`,
        );
    });
    return child;
  }
  evaluate(
    code: string,
    timeout = 30000,
    signal?: AbortSignal,
  ): Promise<{ content: Output[]; isError?: boolean }> {
    const generation = this.generation;
    let runningId: number | undefined;
    const abort = () => {
      if (runningId !== undefined && this.pending?.id === runningId)
        this.stop(
          "JavaScript execution cancelled. In-flight action outcome may be unknown; observe before issuing new actions.",
        );
    };
    signal?.addEventListener("abort", abort, { once: true });
    const task = this.queue.then(
      () =>
        new Promise<{ content: Output[]; isError?: boolean }>((resolve) => {
          if (signal?.aborted || generation !== this.generation) {
            resolve({
              isError: true,
              content: [
                {
                  type: "text",
                  text: "JavaScript cell cancelled before execution because its request was cancelled or its runtime ended.",
                },
              ],
            });
            return;
          }
          const child = this.start();
          const id = ++this.nextId;
          runningId = id;
          const timer = this.cellTimer(timeout);
          this.pending = { id, resolve, timer, deadline: Date.now() + timeout };
          this.service?.send({ type: "begin", id });
          child.send({ type: "eval", id, code });
        }),
    );
    this.queue = task.catch(() => {});
    return task.finally(() => signal?.removeEventListener("abort", abort));
  }
  private cellTimer(ms: number) {
    return setTimeout(
      () =>
        this.stop(
          "JavaScript execution timed out. Runtime reset; mutation outcome may be unknown. Do not replay automatically.",
        ),
      // Node fires timers above 2^31-1 ms immediately.
      Math.min(ms, 2 ** 31 - 1),
    );
  }
  /**
   * Time the user spends answering a consent prompt does not count against the running cell's
   * timeout (src/consent.ts). Returns the function that resumes the remaining time.
   */
  suspendTimeout(): () => void {
    const pending = this.pending;
    if (!pending) return () => {};
    clearTimeout(pending.timer);
    const remaining = Math.max(0, pending.deadline - Date.now());
    return () => {
      if (this.pending !== pending) return;
      pending.deadline = Date.now() + remaining;
      pending.timer = this.cellTimer(remaining);
    };
  }
  reset(): { content: Output[]; isError?: boolean } {
    // A new process, so timers and promise chains from earlier cells cannot keep acting. A cell
    // still running is ended with an uncertain outcome.
    this.stop(
      "JavaScript runtime reset while this cell was running. Its outcome is unknown; observe before retrying.",
    );
    this.afterReset = true;
    return {
      content: [
        {
          type: "text",
          text: "JavaScript runtime reset. Existing apps and browser tabs remain open.",
        },
      ],
    };
  }
  stop(message = "JavaScript runtime reset"): void {
    this.generation++;
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
    const service = this.service;
    this.service = undefined;
    service?.kill("SIGKILL");
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.resolve({
        isError: true,
        content: [{ type: "text", text: message }],
      });
      this.pending = undefined;
      this.native.close();
    }
  }
}
