import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { taskId } from "./browser.js";
import type { Output } from "./cua.js";
import type { NativeWorker } from "./native.js";

export class CuaRepl {
  private child?: ChildProcess;
  private nextId = 0;
  private afterReset = false;
  private lastError = "";
  private queue: Promise<unknown> = Promise.resolve();
  private pending?: {
    id: number;
    resolve: (result: { content: Output[]; isError?: boolean }) => void;
    timer: ReturnType<typeof setTimeout>;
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
          process.env.DESKTOP_USE_NODE_PATH ??
          (process.versions.bun ? "node" : process.execPath),
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          LANG: "en_US.UTF-8",
          DESKTOP_USE_TASK_ID: taskId,
        },
      },
    );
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
        if (message.type === "native" && message.method) {
          void this.native.request(message.method, message.args).then(
            (result) => {
              if (child.connected)
                child.send({
                  type: "native_result",
                  id: message.id,
                  ok: true,
                  result,
                });
            },
            (error) => {
              if (child.connected)
                child.send({
                  type: "native_result",
                  id: message.id,
                  ok: false,
                  error: `${error.code ?? "native_error"}: ${error.message}`,
                });
            },
          );
        } else if (
          message.type === "result" &&
          this.pending?.id === message.id
        ) {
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
  ): Promise<{ content: Output[]; isError?: boolean }> {
    const task = this.queue.then(
      () =>
        new Promise<{ content: Output[]; isError?: boolean }>((resolve) => {
          const child = this.start();
          const id = ++this.nextId;
          const timer = setTimeout(
            () =>
              this.stop(
                "JavaScript execution timed out. Runtime reset; mutation outcome may be unknown. Do not replay automatically.",
              ),
            // Node fires timers above 2^31-1 ms immediately.
            Math.min(timeout, 2 ** 31 - 1),
          );
          this.pending = { id, resolve, timer };
          child.send({ type: "eval", id, code });
        }),
    );
    this.queue = task.catch(() => {});
    return task;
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
    const child = this.child;
    this.child = undefined;
    child?.kill("SIGKILL");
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
