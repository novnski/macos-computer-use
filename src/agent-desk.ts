import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryInput } from "./activity.js";

/** The macos_start_app option that launches an app straight onto the Agent Desk. */
export const onAgentDesk = z
  .boolean()
  .optional()
  .describe(
    "Requires an enabled Agent Desk. Launch without activation, move the app's windows to the desk as they appear and guard the app (new windows and self-activation).",
  );

/**
 * macos_agent_desk: a private virtual display for the agent's windows plus the escape guard.
 * See docs/features/agent-desk.md for the failure contract.
 */
export function registerAgentDeskTools(
  server: McpServer,
  invoke: (
    method: string,
    args: Record<string, unknown>,
  ) => Promise<CallToolResult>,
  outputSchema: z.ZodType,
) {
  server.registerTool(
    "macos_agent_desk",
    {
      title: "Agent Desk (private virtual display)",
      description:
        "Opt-in private virtual display that the user never looks at. Windows there stay off the user's screens, are not throttled as occluded, and can still be captured. status: capability and state, creates nothing. enable: create the desk (screens may blink once). move (moveToAgentDesk): move one window (windowId) or all windows of a running app to the desk and guard the app: new windows are moved there and self-activation is undone and reported as agentDeskEvents in the next result. release: restore this session's windows to their original frames. disable: release this session's windows and remove the desk when no session uses it (force releases everyone). turn_ended, Stop, worker exit and crash recovery also restore windows.",
      inputSchema: z.object({
        action: z.enum(["status", "enable", "move", "release", "disable"]),
        app: z
          .string()
          .min(1)
          .max(1024)
          .optional()
          .describe("move/release: exact bundle ID, app name, PID or path."),
        windowId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("move/release: one window from macos_observe."),
        width: z.number().int().min(640).max(3840).optional(),
        height: z.number().int().min(480).max(2160).optional(),
        hiDPI: z
          .boolean()
          .optional()
          .describe("enable: 2x backing scale; macOS may keep its own mode."),
        force: z
          .boolean()
          .optional()
          .describe("disable: also release other sessions' windows."),
        ...summaryInput,
      }),
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) => invoke("agent_desk", args),
  );
}
