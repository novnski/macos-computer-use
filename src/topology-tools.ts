import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryInput } from "./activity.js";
import { windowOperations } from "./topology.js";

// MCP tools for desktop topology and background window operations
// (docs/features/topology.md).

type Shared = {
  outputSchema: z.ZodType;
  app: z.ZodType;
  readOnly: Record<string, boolean>;
  mutation: Record<string, boolean>;
};

export function registerTopologyTools(
  server: McpServer,
  invoke: (
    method: string,
    args?: Record<string, unknown>,
  ) => Promise<CallToolResult>,
  shared: Shared,
) {
  server.registerTool(
    "macos_layout",
    {
      title: "Read desktop topology",
      description:
        "Read displays (IDs, global top-left point bounds, visible frames without menu bar/Dock, scale, arrangement, mirroring), Spaces per display (current, full screen), every app's layer-0 windows front to back with display/Space membership, and where the user works (frontmost app, focused window, pointer display). Read-only; bounded by limit. Titles need Screen Recording.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(1000).default(200),
      }),
      outputSchema: shared.outputSchema,
      annotations: shared.readOnly,
    },
    (args) => invoke("macos_layout", args),
  );
  server.registerTool(
    "macos_window",
    {
      title: "Arrange one app window",
      description:
        "Read or change one window of a target app through Accessibility, in the background: get, set_frame (any of x/y/width/height in global points), move_to_display (keeps relative position, clamps into the visible frame), move_to_agent_display (to a display other than the user's focus display; fails with no_agent_display on one display), minimize, unminimize, enter_full_screen, exit_full_screen, raise (within its app, no activation), close (AX close button; only when the user asked). Returns the read-back frame; apps may constrain it (matched:false). Mutations invalidate observations; never replay after an error or timeout.",
      inputSchema: z
        .object({
          app: shared.app,
          operation: z.enum(windowOperations),
          windowId: z.number().int().positive().optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          width: z.number().finite().positive().optional(),
          height: z.number().finite().positive().optional(),
          displayId: z.number().int().nonnegative().optional(),
          allowSpaceSwitch: z
            .boolean()
            .optional()
            .describe(
              "Required for enter/exit_full_screen: the display switches Spaces and macOS activates the app. Only when the user asked.",
            ),
          ...summaryInput,
        })
        .refine(
          (v) =>
            v.operation !== "set_frame" ||
            [v.x, v.y, v.width, v.height].some((item) => item !== undefined),
          "set_frame needs at least one of x, y, width or height",
        )
        .refine(
          (v) => v.operation !== "move_to_display" || v.displayId !== undefined,
          "move_to_display needs displayId",
        ),
      outputSchema: shared.outputSchema,
      // close can discard a window; the other operations only move or resize it. Local only.
      annotations: { ...shared.mutation, openWorldHint: false },
    },
    (args) => invoke("window", args),
  );
}
