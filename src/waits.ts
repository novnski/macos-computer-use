import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { NativeError, NativeWorker, workerSocket } from "./native.js";

/** Event-driven waits: see docs/features/waits.md for the contract and failure modes. */
export type WaitMatch = {
  role?: string;
  subrole?: string;
  title?: string;
  identifier?: string;
  value?: string;
  description?: string;
  exact?: boolean;
};
export type WaitCondition =
  | {
      kind: "element";
      state: "appears" | "disappears" | "enabled" | "focused" | "valueChanged";
      match: WaitMatch;
      fromValue?: string;
    }
  | {
      kind: "window";
      event: "created" | "closed";
      type?: "any" | "window" | "sheet" | "dialog";
      title?: string;
      exact?: boolean;
    }
  | { kind: "focusChanged"; match?: WaitMatch }
  | {
      kind: "app";
      event: "launched" | "terminated" | "notResponding";
      bundleId?: string;
      thresholdMs?: number;
    }
  | { kind: "visualSettle"; quietMs?: number; windowId?: number }
  | {
      kind: "file";
      path: string;
      state: "exists" | "stable";
      stableMs?: number;
    };
export type WaitOptions = {
  mode?: "any" | "all";
  timeoutMs?: number;
  recheckMs?: number;
  observe?: boolean;
  emit?: boolean;
  limit?: number;
  depth?: number;
};
export type WaitResult = {
  waitId: string;
  matched: true;
  mode: "any" | "all";
  elapsedMs: number;
  matchedConditions: number[];
  trigger: string;
  conditions: Record<string, unknown>[];
  events: Record<string, unknown>;
  resources: Record<string, unknown>;
  observation?: Record<string, unknown> | null;
  observationError?: { code: string; message: string };
  observationSkipped?: string;
};
type NativeCall = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

const text = (max: number) => z.string().min(1).max(max);
const match = z
  .object({
    role: text(200).optional(),
    subrole: text(200).optional(),
    title: z.string().max(4000).optional(),
    identifier: z.string().max(4000).optional(),
    value: z.string().max(100000).optional(),
    description: z.string().max(4000).optional(),
    exact: z
      .boolean()
      .optional()
      .describe(
        "Exact equality for title/identifier/value/description (default substring). Role and subrole are always exact.",
      ),
  })
  .describe("Accessibility element filter; every given field must match.");
export const waitCondition = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("element"),
    state: z
      .enum(["appears", "disappears", "enabled", "focused", "valueChanged"])
      .describe(
        "appears/disappears/enabled/focused hold while true (including at the start); valueChanged latches once the first match differs from its starting value or fromValue.",
      ),
    match,
    fromValue: z.string().max(100000).optional(),
  }),
  z.object({
    kind: z.literal("window"),
    event: z
      .enum(["created", "closed"])
      .describe("Relative to the wait start; closed needs one open at start."),
    type: z.enum(["any", "window", "sheet", "dialog"]).optional(),
    title: text(4000).optional(),
    exact: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("focusChanged"),
    match: match.optional().describe("Optional filter for the new focus."),
  }),
  z.object({
    kind: z.literal("app"),
    event: z
      .enum(["launched", "terminated", "notResponding"])
      .describe(
        "launched: a new process with bundleId; terminated: no process of bundleId (or the target app) remains; notResponding: one AX request to the target exceeds thresholdMs.",
      ),
    bundleId: text(1024).optional(),
    thresholdMs: z.number().int().min(250).max(10000).optional(),
  }),
  z.object({
    kind: z.literal("visualSettle"),
    quietMs: z
      .number()
      .int()
      .min(100)
      .max(10000)
      .optional()
      .describe(
        "No changed ScreenCaptureKit frame for this long (default 500).",
      ),
    windowId: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    path: text(1024).describe(
      "Absolute path; only stat/vnode events, never read.",
    ),
    state: z.enum(["exists", "stable"]),
    stableMs: z.number().int().min(100).max(60000).optional(),
  }),
]);
export const waitInput = z.object({
  app: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      "Target app (exact bundle ID, name, PID or .app path). Required for element, window, focusChanged, notResponding and visualSettle conditions.",
    ),
  conditions: z.array(waitCondition).min(1).max(16),
  mode: z.enum(["any", "all"]).default("any"),
  timeoutMs: z.number().int().min(0).max(120000).default(10000),
  recheckMs: z
    .number()
    .int()
    .min(250)
    .max(5000)
    .default(1000)
    .describe("Low-frequency safety-net re-evaluation between events."),
  observe: z
    .boolean()
    .default(true)
    .describe("Return a fresh observation of the target app after a match."),
  limit: z.number().int().min(1).max(2000).optional(),
  depth: z.number().int().min(1).max(30).optional(),
});
const outputSchema = z.object({
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      details: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

/** One request on a separate connection; the waiting connection is busy until its wait ends. */
function sideRequest(
  payload: Record<string, unknown>,
  path = workerSocket(),
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new NativeError("worker_timeout", "Worker did not answer"));
    }, 3000);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ id: 1, ...payload })}\n`),
    );
    socket.on("data", (chunk) => {
      buffer += chunk.toString();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      socket.destroy();
      const reply = JSON.parse(buffer.slice(0, end)) as {
        ok: boolean;
        result?: Record<string, unknown>;
        error?: { code: string; message: string };
      };
      if (reply.ok && reply.result) resolve(reply.result);
      else
        reject(
          new NativeError(
            reply.error?.code ?? "native_error",
            reply.error?.message ?? "Native request failed",
          ),
        );
    });
  });
}

/**
 * Tracks this server's in-flight wait IDs so MCP request cancellation and turn_ended can end a wait
 * that blocks the serialized native connection. Cell timeouts, js_reset and client shutdown already
 * close that connection, which the worker treats as cancellation.
 */
export class WaitAwareWorker extends NativeWorker {
  private readonly inflight = new Set<string>();
  private readonly cancelled = new Map<string, string>();
  override async request(
    method: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (method !== "wait") return super.request(method, args, signal);
    const waitId =
      typeof args.waitId === "string" && args.waitId
        ? args.waitId
        : randomUUID();
    this.inflight.add(waitId);
    try {
      return await super.request(method, { ...args, waitId });
    } catch (error) {
      const reason = this.cancelled.get(waitId);
      // Only a connection this class dropped to cancel is reported as cancellation; a native
      // result such as wait_timeout stays what it was.
      if (
        reason &&
        error instanceof NativeError &&
        ["server_closed", "worker_disconnected"].includes(error.code)
      )
        throw new NativeError(
          "wait_cancelled",
          `The wait was cancelled (${reason}). Observe before deciding what to do.`,
        );
      throw error;
    } finally {
      this.inflight.delete(waitId);
      this.cancelled.delete(waitId);
    }
  }
  /** Ends in-flight (or still queued) waits; returns how many were targeted. */
  async cancelWaits(
    reason: string,
    ids: string[] = [...this.inflight],
  ): Promise<number> {
    const targets = ids.filter((id) => this.inflight.has(id));
    if (!targets.length) return 0;
    for (const id of targets) this.cancelled.set(id, reason);
    // The development stdio transport has no side channel; dropping it ends the wait.
    if (process.env.MACOS_COMPUTER_USE_WORKER_MODE === "stdio") {
      this.close();
      return targets.length;
    }
    // A wait still queued behind worker startup is not connected yet: retry until the worker
    // answers (an ID that has not arrived is refused when it does) or the wait settles.
    const deadline = Date.now() + 15000;
    while (targets.some((id) => this.inflight.has(id))) {
      try {
        await sideRequest({ method: "wait_cancel", waitIds: targets, reason });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (
          !["ENOENT", "ECONNREFUSED"].includes(code) ||
          Date.now() > deadline
        ) {
          this.close();
          break;
        }
        await sleep(200);
      }
    }
    return targets.length;
  }
}

export function runWait(
  native: NativeCall,
  app: string | undefined,
  conditions: WaitCondition | WaitCondition[],
  options: WaitOptions = {},
): Promise<WaitResult> {
  const { emit: _emit, ...rest } = options;
  return native("wait", {
    ...(app ? { app } : {}),
    conditions: Array.isArray(conditions) ? conditions : [conditions],
    ...rest,
  }) as unknown as Promise<WaitResult>;
}

export function describeWait(result: WaitResult): string {
  const extra = result.observationError
    ? ` Observation failed (${result.observationError.code}); read state before acting.`
    : result.observationSkipped
      ? ` No observation (${result.observationSkipped}).`
      : "";
  return `Wait matched condition(s) ${result.matchedConditions.join(", ")} after ${result.elapsedMs} ms (trigger ${result.trigger}).${extra}`;
}

export const waitDocumentation =
  "Waits: await app.waitFor(condition | [conditions], {mode?:'any'|'all', timeoutMs?, recheckMs?}) blocks until it holds (event-driven, default 10 s, max 120 s; give the js call a larger timeout_ms) and refreshes state for the next action; cua.waitFor(conditions, {app?}) covers app-less conditions. Kinds: {kind:'element', state:'appears'|'disappears'|'enabled'|'focused'|'valueChanged', match:{role?,subrole?,title?,identifier?,value?,description?,exact?}}, {kind:'window', event:'created'|'closed', type?:'sheet'|'dialog'|'window'}, {kind:'focusChanged'}, {kind:'app', event:'launched'|'terminated'|'notResponding', bundleId?}, {kind:'visualSettle', quietMs?}, {kind:'file', path, state:'exists'|'stable', stableMs?}. A timeout throws wait_timeout.";

export function registerWaitTool(server: McpServer, worker: WaitAwareWorker) {
  server.registerTool(
    "macos_wait",
    {
      title: "Wait for a UI, app, visual or file condition",
      description:
        "Block until conditions hold (mode any/all) or timeoutMs elapses (default 10000, max 120000). Event-driven: accessibility notifications, app launch/quit, ScreenCaptureKit frame status and file events, plus a low-frequency recheck. Returns the matched condition indices, elapsed time and trigger; with app and observe (default) it also returns a fresh observation valid for one action. Timeout fails with wait_timeout. Read-only: never sends input.",
      inputSchema: waitInput,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, ctx: { mcpReq?: { signal?: AbortSignal } }) => {
      const waitId = randomUUID();
      const signal = ctx?.mcpReq?.signal;
      const abort = () => {
        void worker.cancelWaits("request_cancelled", [waitId]);
      };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        const data = await worker.request("wait", { ...args, waitId });
        const output = { ok: true, data };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(output) }],
          structuredContent: output,
        };
      } catch (error) {
        const output = {
          ok: false,
          error: {
            code: error instanceof NativeError ? error.code : "server_error",
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof NativeError && error.details
              ? { details: error.details }
              : {}),
          },
        };
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify(output) }],
          structuredContent: output,
        };
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    },
  );
}
