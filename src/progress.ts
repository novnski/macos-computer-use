// MCP progress notifications (docs/features/protocol.md, items 1–9). One reporter per tool call
// owns every notification for that call (a heartbeat, the worker's step lines, a consent prompt),
// so sources never add up past the rate limit and `progress` always increases.
import { AsyncLocalStorage } from "node:async_hooks";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { batchBudget } from "./batch.js";
import { nativeRequestTimeout } from "./native.js";

const quietMs = 1000;
const fastIntervalMs = 1000;
const slowIntervalMs = 5000;
const slowAfterMs = 30000;
const maxNotifications = 300;
const graceMs = 10000;

type Step = { done: number; total: number; startedAt: number; kind?: string };

export class Progress {
  private readonly started = Date.now();
  private sent = 0;
  private last = 0;
  private lastAt = 0;
  private closed = false;
  private extraMs = 0;
  private note?: string;
  /** A new note goes out at the next tick instead of waiting out the interval. */
  private noteChanged = false;
  private step?: Step;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly ctx: ServerContext,
    private readonly token: string | number,
    private readonly tool: string,
    /** The call's own time budget: reported as `total` (seconds) unless the call counts steps. */
    private readonly totalMs: number | undefined,
    /** After this (plus grace and extensions) the heartbeat stops so outer timeouts can fire. */
    private readonly limitMs: number,
  ) {
    this.timer = setInterval(() => this.tick(), 250);
    this.timer.unref?.();
  }

  /** A consent prompt or similar: what the call is waiting for, and for how much longer at most. */
  waiting(note: string | undefined, extendMs = 0) {
    if (note !== this.note) this.noteChanged = true;
    this.note = note;
    this.extraMs += extendMs;
    this.tick();
  }
  /** Countable work: `done` of `total` units, the next one of `kind` running. */
  steps(done: number, total: number, kind?: string) {
    if (!(total > 0) || done < 0) return;
    if (!this.step || this.step.done !== done || this.step.total !== total)
      this.step = { done, total, startedAt: Date.now(), kind };
    this.tick();
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
  }

  private tick() {
    if (this.closed) return;
    const now = Date.now();
    const elapsed = now - this.started;
    if (elapsed < quietMs) return;
    if (
      this.sent >= maxNotifications ||
      elapsed > this.limitMs + graceMs + this.extraMs
    ) {
      this.close();
      return;
    }
    const interval = elapsed < slowAfterMs ? fastIntervalMs : slowIntervalMs;
    if (now - this.lastAt < interval && !this.noteChanged) return;
    let progress: number;
    let total: number | undefined;
    const seconds = Math.round(elapsed / 100) / 10;
    let message: string;
    if (this.step) {
      // The running step counts as a fraction below one that grows with its time.
      const running = (now - this.step.startedAt) / 1000;
      const fraction =
        this.step.done < this.step.total
          ? Math.min(0.99, running / (running + 2))
          : 0;
      progress = this.step.done + fraction;
      total = this.step.total;
      const doing =
        this.step.done < this.step.total
          ? `step ${this.step.done + 1} of ${this.step.total}${this.step.kind ? ` (${this.step.kind})` : ""} running`
          : `${this.step.total} steps done`;
      message = `${this.tool}: ${this.note ?? doing}, ${seconds} s`;
    } else {
      progress = seconds;
      const budget =
        this.totalMs !== undefined ? this.totalMs + this.extraMs : undefined;
      total =
        budget !== undefined && budget / 1000 >= seconds
          ? Math.round(budget / 100) / 10
          : undefined;
      message = `${this.tool}: ${this.note ?? "running"}, ${seconds} s${total !== undefined ? ` of at most ${total} s` : ""}`;
    }
    if (progress <= this.last)
      progress = Math.round((this.last + 0.01) * 1000) / 1000;
    if (total !== undefined && progress > total) return;
    this.last = progress;
    this.lastAt = now;
    this.noteChanged = false;
    this.sent++;
    void this.ctx.mcpReq
      .notify({
        method: "notifications/progress",
        params: {
          progressToken: this.token,
          progress,
          ...(total !== undefined ? { total } : {}),
          message,
        },
      })
      .catch(() => {});
  }
}

const calls = new AsyncLocalStorage<Progress>();
const byContext = new WeakMap<object, Progress>();
/** The reporter of the tool call this code runs in, if its client asked for progress. */
export const currentProgress = () => calls.getStore();
/** The reporter of a call known by its MCP request context (js cells run outside it). */
export const progressFor = (ctx: ServerContext | undefined) =>
  ctx ? byContext.get(ctx) : undefined;

const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
/** The call's own budget in milliseconds, where the tool has one (item 4). */
function budget(
  tool: string,
  args: Record<string, unknown>,
): number | undefined {
  switch (tool) {
    case "macos_wait":
      return number(args.timeoutMs) ?? 30000;
    case "macos_batch":
      return batchBudget(args);
    case "js":
      return number(args.timeout_ms) ?? 30000;
    case "macos_read_text":
      return (number(args.timeoutMs) ?? 45000) + 8000;
    default:
      return undefined;
  }
}

/**
 * Wraps every tool registered after this call: a call whose request carries a progress token gets
 * a reporter for its lifetime, closed before its result is returned.
 */
export function installProgress(server: McpServer) {
  const register = server.registerTool.bind(server) as (
    ...args: unknown[]
  ) => unknown;
  (server as unknown as { registerTool: unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (...args: unknown[]) => unknown,
  ) =>
    register(name, config, async (...args: unknown[]) => {
      const ctx = args[args.length - 1] as ServerContext;
      const token = ctx?.mcpReq?._meta?.progressToken;
      if (token === undefined) return handler(...args);
      const input = (args.length > 1 ? args[0] : {}) as Record<string, unknown>;
      const total = budget(name, input ?? {});
      const progress = new Progress(
        ctx,
        token,
        name,
        total,
        Math.max(total ?? 0, nativeRequestTimeout(input ?? {})),
      );
      byContext.set(ctx, progress);
      // A batch counts steps from the start, so its progress never switches units.
      if (name === "macos_batch" && Array.isArray(input?.steps))
        progress.steps(0, input.steps.length);
      try {
        return await calls.run(progress, () => handler(...args));
      } finally {
        progress.close();
      }
    });
}
