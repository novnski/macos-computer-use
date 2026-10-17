import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryInput } from "./activity.js";
import { cancellationScope, NativeError, type NativeWorker } from "./native.js";
import { dragArgs } from "./native-actions.js";

/** macos_batch, action effects and expectations: see docs/features/batch.md. */

// Schemas stay small (failure mode 15d): Codex drops the whole server when one tool's schema is
// too large. The worker enforces which fields each step type accepts and validates `expect.wait`.
// Schemas stay small (failure mode 15d): Codex drops the whole server when one tool's schema is
// too large. Ranges, lengths and which fields each step type accepts are enforced by the worker
// (invalid_step / invalid_expectation), not repeated here.
export const expectSchema = z
  .object({
    elementId: z.string().optional(),
    value: z.string().optional(),
    title: z.string().optional(),
    state: z.enum(["exists", "gone"]).optional(),
    exact: z.boolean().optional(),
    window: z
      .object({
        title: z.string().optional(),
        type: z.enum(["any", "window", "sheet", "dialog"]).optional(),
      })
      .optional(),
    wait: z.looseObject({}).optional(),
    timeoutMs: z.number().optional(),
  })
  .describe(
    "Checked after the action: elementId with value/title/state, window (new), or wait (a macos_wait condition). timeoutMs 0: met|unmet; up to 10000: met|timeout.",
  );

/** Shared by every native action tool and batch step. */
export const actionOptions = {
  expect: expectSchema.optional(),
  settleMs: z
    .number()
    .optional()
    .describe("Full effect or expect: max quiet wait, 0-5000 ms."),
  effect: z
    .literal("full")
    .optional()
    .describe("Diff the whole window, with details (slower)."),
};

export const effectDescription =
  'Results carry effect {kind: changed|no_visible_change|unknown, summary}: a quick check of the target, focus and windows (effect "full" diffs the window), an observation, not proof of intent';

const number = z.number().optional();
const text = z.string().optional();
const step = z.strictObject({
  type: z.enum([
    "click",
    "set_value",
    "type_text",
    "press_key",
    "scroll",
    "drag",
    "move",
    "wait",
    "capture",
  ]),
  elementId: text,
  textId: text,
  markId: z.union([z.string(), z.number()]).optional(),
  x: number,
  y: number,
  to_x: number,
  to_y: number,
  text,
  key: text,
  button: z.enum(["left", "right", "middle"]).optional(),
  count: number,
  durationMs: number,
  direction: z.enum(["up", "down", "left", "right"]).optional(),
  amount: number,
  ms: number,
  windowId: number,
  limit: number,
  depth: number,
  delivery: z.enum(["background", "foreground"]).optional(),
  target: z.literal("focused").optional(),
  mode: z.enum(["insert", "replace"]).optional(),
  overwrite: z.boolean().optional(),
  disableSubstitutions: z.boolean().optional(),
  textRoute: z.enum(["auto", "accessibility", "keys", "value"]).optional(),
  points: z.array(z.object({ x: z.number(), y: z.number() })).optional(),
  pointerRoute: text,
  backgroundModifier: text,
  ...actionOptions,
});
export const batchInput = z.object({
  app: z.string(),
  observationId: z
    .string()
    .describe(
      "Authorizes and is consumed by the batch; steps are re-checked against it.",
    ),
  windowId: number,
  steps: z
    .array(step)
    .min(1)
    .max(50)
    .describe(
      "Action steps take their single tool's arguments; wait {ms}; capture {windowId, limit, depth}.",
    ),
  finalCapture: z.boolean().optional(),
  delivery: z.enum(["background", "foreground"]).optional(),
  // Defaults for steps that omit them; described on the step fields.
  settleMs: z.number().optional(),
  effect: z.literal("full").optional(),
  // One timeline entry per batch, with its step counts (docs/features/activity.md).
  ...summaryInput,
});

type Json = Record<string, unknown>;
type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** Moves each capture's PNG into MCP image content; the JSON keeps its metadata and content index. */
function splitImages(data: Json): { data: Json; images: Content[] } {
  const images: Content[] = [];
  const strip = (capture: unknown): unknown => {
    if (!capture || typeof capture !== "object") return capture;
    const { screenshot, ...rest } = capture as Json;
    if (!screenshot || typeof screenshot !== "object") return capture;
    const { data: bytes, ...metadata } = screenshot as Json;
    if (typeof bytes !== "string") return capture;
    images.push({ type: "image", data: bytes, mimeType: "image/png" });
    return {
      ...rest,
      screenshot: { ...metadata, contentIndex: images.length },
    };
  };
  const steps = Array.isArray(data.steps)
    ? (data.steps as Json[]).map((item) =>
        item.capture ? { ...item, capture: strip(item.capture) } : item,
      )
    : data.steps;
  return {
    data: { ...data, steps, finalCapture: strip(data.finalCapture) },
    images,
  };
}

/**
 * The batch's own budget: every declared wait, hold and expectation, a settle cap and margin per
 * action step, and captures. The native request timer and the Executor gateway both add it to
 * their transport overhead (nativeRequestTimeout), so a valid long batch is not cut off. Takes raw
 * arguments because the gateway forwards them unparsed.
 */
export function batchBudget(args: Record<string, unknown>): number {
  const number = (value: unknown, fallback = 0) =>
    typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : fallback;
  const steps = Array.isArray(args.steps)
    ? (args.steps as Record<string, unknown>[])
    : [];
  let total = args.finalCapture ? 15000 : 0;
  for (const item of steps) {
    if (item?.type === "wait") total += number(item.ms);
    else if (item?.type === "capture") total += 15000;
    else
      total +=
        number(item?.durationMs) * number(item?.count, 1) +
        number(
          (item?.expect as Record<string, unknown> | undefined)?.timeoutMs,
        ) +
        number(item?.settleMs, number(args.settleMs, 1000)) +
        8000;
  }
  return total;
}

export function registerBatchTool(server: McpServer, worker: NativeWorker) {
  server.registerTool(
    "macos_batch",
    {
      title: "Run several actions in one call",
      description: `One call, one model turn, for steps known in advance (click a field, type_text, press_key Return). Up to 50 steps against one app in order under one action lock, authorized by one observation. Steps take the single tools' arguments and checks (click, set_value, type_text, press_key, scroll, drag, move; target "focused"; no foreground leases), plus wait {ms} and capture (paired observation and image). finalCapture's observation authorizes one next action. Stops at the first error, refusal or unmet expectation (later steps not_executed, never replayed). ${effectDescription}`,
      inputSchema: batchInput,
      // No outputSchema or structuredContent (docs/features/batch.md, result shape): Codex shows
      // the model only structuredContent when it is present, which would hide capture images.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx: { mcpReq?: { signal?: AbortSignal } }) => {
      try {
        // Drag paths go to the worker as [x, y] pairs, as from macos_drag.
        const steps = args.steps.map((step) =>
          step.type === "drag" ? dragArgs(step) : step,
        );
        const signal = ctx?.mcpReq?.signal;
        const request = () =>
          worker.request(
            "batch",
            { ...args, steps, timeoutMs: batchBudget(args) },
            signal,
          );
        const raw = signal
          ? await cancellationScope.run(signal, request)
          : await request();
        const { data, images } = splitImages(raw);
        const stopped = data.status === "stopped";
        const output = stopped
          ? { ok: false, data, error: data.error as Json }
          : { ok: true, data };
        return {
          ...(stopped ? { isError: true } : {}),
          content: [
            { type: "text" as const, text: JSON.stringify(output) },
            ...images,
          ],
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
        };
      }
    },
  );
}
