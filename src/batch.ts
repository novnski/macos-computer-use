import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryInput } from "./activity.js";
import { NativeError, type NativeWorker } from "./native.js";
import {
  dragArgs,
  dragPoints,
  focusedTarget,
  typeTextOptions,
} from "./native-actions.js";
import { waitCondition } from "./waits.js";

/** macos_batch, action effects and expectations: see docs/features/batch.md. */

export const expectSchema = z
  .object({
    elementId: z
      .string()
      .min(1)
      .max(20)
      .optional()
      .describe("Element from the authorizing observation."),
    value: z.string().max(100000).optional(),
    title: z.string().max(4000).optional(),
    state: z.enum(["exists", "gone"]).optional(),
    exact: z
      .boolean()
      .optional()
      .describe(
        "Exact match (default true for elementId, false for window titles); false matches a substring.",
      ),
    window: z
      .object({
        title: z.string().max(4000).optional(),
        type: z.enum(["any", "window", "sheet", "dialog"]).optional(),
        exact: z.boolean().optional(),
      })
      .optional()
      .describe("A window or sheet that did not exist before the action."),
    wait: waitCondition
      .optional()
      .describe(
        "Any macos_wait condition; edge conditions (valueChanged, created, closed, focusChanged, launched) count from before the action.",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .default(0)
      .describe(
        "0 checks once after the action settles (met or unmet); more waits for it (met or timeout).",
      ),
  })
  .refine(
    (v) =>
      [v.elementId, v.window, v.wait].filter((item) => item !== undefined)
        .length === 1,
    "Supply exactly one of elementId, window or wait",
  )
  .describe(
    "Checked after the action: result met, unmet or timeout. In a batch anything but met stops it.",
  );

/** Shared by every native action tool. */
export const actionOptions = {
  expect: expectSchema.optional(),
  settleMs: z
    .number()
    .int()
    .min(0)
    .max(5000)
    .optional()
    .describe(
      "Longest wait for the app to go quiet before the effect is read (default 1000).",
    ),
};

export const effectDescription =
  "The result's effect {kind: changed | no_visible_change | unknown, summary} is a bounded accessibility diff after a short settle: an observed change, not proof of intent.";

const point = z.number().finite();
const elementId = z.string().min(1).max(20);
const delivery = z.enum(["background", "foreground"]).optional();
const pointerRoute = z
  .enum(["auto", "pid", "skylight", "skylight_primer"])
  .optional();
const backgroundModifier = z.enum(["auto", "command", "none"]).optional();
const action = { delivery, ...actionOptions };
const step = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("click"),
    elementId: elementId.optional(),
    textId: z.string().min(1).max(64).optional(),
    markId: z
      .union([z.string().regex(/^m?[1-9][0-9]{0,3}$/), z.number().int().min(1)])
      .optional(),
    x: point.optional(),
    y: point.optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    count: z.number().int().min(1).max(3).optional(),
    key: z.string().min(1).max(100).optional(),
    durationMs: z.number().int().min(0).max(120000).optional(),
    target: focusedTarget,
    pointerRoute,
    backgroundModifier,
    ...action,
  }),
  z.strictObject({
    type: z.literal("set_value"),
    elementId,
    text: z.string().max(100000),
    ...action,
  }),
  z.strictObject({
    type: z.literal("type_text"),
    text: z.string().min(1).max(100000),
    ...typeTextOptions,
    ...action,
  }),
  z.strictObject({
    type: z.literal("press_key"),
    key: z.string().min(1).max(100),
    durationMs: z.number().int().min(0).max(120000).optional(),
    target: focusedTarget,
    ...action,
  }),
  z.strictObject({
    type: z.literal("scroll"),
    elementId: elementId.optional(),
    textId: z.string().min(1).max(64).optional(),
    markId: z
      .union([z.string().regex(/^m?[1-9][0-9]{0,3}$/), z.number().int().min(1)])
      .optional(),
    x: point.optional(),
    y: point.optional(),
    direction: z.enum(["up", "down", "left", "right"]),
    amount: z.number().int().min(1).max(3000).optional(),
    ...action,
  }),
  z.strictObject({
    type: z.literal("drag"),
    x: point.optional(),
    y: point.optional(),
    to_x: point.optional(),
    to_y: point.optional(),
    points: dragPoints,
    pointerRoute,
    backgroundModifier,
    ...action,
  }),
  z.strictObject({
    type: z.literal("move"),
    elementId: elementId.optional(),
    x: point.optional(),
    y: point.optional(),
    durationMs: z.number().int().min(0).max(10000).optional(),
    pointerRoute,
    ...action,
  }),
  z.strictObject({
    type: z.literal("wait"),
    ms: z.number().int().min(0).max(10000),
  }),
  z.strictObject({
    type: z.literal("capture"),
    windowId: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(2000).optional(),
    depth: z.number().int().min(1).max(30).optional(),
  }),
]);
const captureOptions = z.object({
  windowId: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(2000).optional(),
  depth: z.number().int().min(1).max(30).optional(),
});
export const batchInput = z.object({
  app: z.string().min(1).max(1024).describe("The observed app."),
  observationId: z
    .string()
    .uuid()
    .describe(
      "Authorizes the whole batch and is consumed by it. Each step is re-checked against it: a moved or vanished target stops the batch (stale_target).",
    ),
  windowId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Coordinates must lie in this window; default capture window."),
  steps: z.array(step).min(1).max(50),
  finalCapture: z
    .union([z.boolean(), captureOptions])
    .optional()
    .describe(
      "Paired observation and image after the last step; its observation authorizes one following action.",
    ),
  delivery: delivery.describe("Default delivery for action steps."),
  settleMs: actionOptions.settleMs,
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
      description: `Run up to 50 steps against one app in order, under one action lock, authorized by one observation: click, set_value, type_text, press_key, scroll, drag, move (hover) (same arguments and checks as the single tools, including target "focused", plus expect; no foreground leases), wait {ms} and capture (paired observation and image at that point). Stops at the first error, refusal or unmet expectation; later steps are reported not_executed and nothing is replayed. ${effectDescription} Element IDs and coordinates come from the authorizing observation.`,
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
        const raw = await worker.request(
          "batch",
          { ...args, steps, timeoutMs: batchBudget(args) },
          ctx?.mcpReq?.signal,
        );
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
