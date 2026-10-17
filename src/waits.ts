import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { NativeError, NativeWorker, workerSocket } from "./native.js";
import { waitText } from "./perception.js";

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
        "Exact instead of substring; role and subrole are always exact.",
      ),
  })
  .describe("Every given field must match.");
export const waitCondition = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("element"),
    state: z
      .enum(["appears", "disappears", "enabled", "focused", "valueChanged"])
      .describe(
        "valueChanged latches on the first change from the start value or fromValue; the others hold while true.",
      ),
    match,
    fromValue: z.string().max(100000).optional(),
  }),
  z.object({
    kind: z.literal("window"),
    event: z
      .enum(["created", "closed"])
      .describe("Since the wait started; closed needs one open then."),
    type: z.enum(["any", "window", "sheet", "dialog"]).optional(),
    title: text(4000).optional(),
    exact: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("focusChanged"),
    // Same fields as element.match; the worker validates them (invalid_condition).
    match: z
      .looseObject({})
      .optional()
      .describe("Filter for the new focus, with element.match's fields."),
  }),
  z.object({
    kind: z.literal("app"),
    event: z
      .enum(["launched", "terminated", "notResponding"])
      .describe("notResponding: one AX request exceeds thresholdMs."),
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
      .describe("No changed frame for this long (default 500)."),
    windowId: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    path: text(1024).describe("Absolute path; never read."),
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
      "Required for element, window, focusChanged, notResponding and visualSettle.",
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
    .describe("Safety-net re-evaluation interval."),
  observe: z
    .boolean()
    .default(true)
    .describe("Return a fresh observation after a match."),
  limit: z.number().int().min(1).max(2000).optional(),
  depth: z.number().int().min(1).max(30).optional(),
  format: z
    .enum(["text", "json"])
    .default("text")
    .describe("Form of the returned observation, as in macos_observe."),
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

/** One request on a separate connection, answered even while this session's connection runs an action. */
export function sideRequest(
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
 * Tracks this server's in-flight wait IDs so MCP request cancellation and turn_ended can end a wait.
 * A wait runs beside the session's other requests on its native connection (NativeWorker); cell
 * timeouts, js_reset and client shutdown close that connection, which the worker treats as
 * cancellation.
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
        "Block until conditions hold (mode any/all) or timeoutMs passes (default 10000, max 120000). Event-driven (AX notifications, app launch/quit, frames, file events) with a periodic recheck. Returns the matched indices, elapsed time and trigger, and with app and observe a fresh observation for one action. Timeout fails with wait_timeout. Never sends input.",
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
        const { format, ...wait } = args;
        const data = await worker.request("wait", { ...wait, waitId });
        const output = { ok: true, data };
        return {
          content: [{ type: "text" as const, text: waitText(data, format) }],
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
