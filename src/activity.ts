import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";

/** Activity timeline, per-session cursors, presence and keep-awake: docs/features/activity.md. */

/**
 * The shared `summary` field of every mutating tool: one user-facing line for the activity timeline
 * (like Claude's action_summary). Spread into each mutating tool's input schema.
 */
export const summaryInput = {
  summary: z
    .string()
    .max(200)
    .optional()
    .describe(
      'User-facing line for the activity timeline, e.g. "Sends the reply". No secrets.',
    ),
};
export type SummaryOption = { summary?: string };
/** The summary of cua options, when the caller supplied one. */
export function summaryArg(options: SummaryOption | undefined): SummaryOption {
  return typeof options?.summary === "string"
    ? { summary: options.summary }
    : {};
}

/**
 * Worker launch flags for an isolated activity directory and E2E simulations. The worker honors
 * them only on a private transport (stdio or a non-default socket), never on the user's worker.
 */
export function activityArgs(): string[] {
  const args: string[] = [];
  const directory = process.env.MACOS_COMPUTER_USE_ACTIVITY_DIR;
  if (directory) args.push("--activity-dir", directory);
  if (process.env.MACOS_COMPUTER_USE_E2E_REDUCE_MOTION === "1")
    args.push("--e2e-reduce-motion");
  // Measurement only (e2e/bench.ts --env MACOS_COMPUTER_USE_ACTIVITY=off): no timeline, notices,
  // keep-awake or cursor motion, to compare action timings with and without them.
  if (process.env.MACOS_COMPUTER_USE_ACTIVITY === "off")
    args.push("--activity-off");
  const idle = Number(process.env.MACOS_COMPUTER_USE_E2E_KEEP_AWAKE_IDLE_S);
  if (Number.isFinite(idle) && idle > 0)
    args.push("--e2e-keep-awake-idle", String(idle));
  return args;
}

export const activityDocumentation = `Every app action accepts {summary: "Sends the reply to Alex"}: one short user-facing line recorded in the user's activity timeline (never typed text or secrets); for example app.click(4, {summary: "Opens the Export dialog"}) or app.setValue(2, text, {summary: "Fills in the subject"}). cua.getActivity({limit?}) returns this session's own recent timeline entries (metadata only). While a task is active the Mac does not idle-sleep; cua.keepDisplayAwake(true) also keeps the display on, only when the user allowed it from the menu-bar item.`;

export function registerActivityTool(
  server: McpServer,
  invoke: (
    method: string,
    args: Record<string, unknown>,
  ) => Promise<CallToolResult>,
  outputSchema: z.ZodType,
) {
  server.registerTool(
    "macos_activity",
    {
      title: "Read this session's activity",
      description:
        "Read this session's own recent actions from the user's local activity timeline: time, app, operation, your summary, outcome or error code, effect kind. Metadata only; other sessions' entries are never returned, and nothing can be cleared or changed here.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(500).default(50),
      }),
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ limit }) => invoke("activity", { operation: "list", limit }),
  );
}
