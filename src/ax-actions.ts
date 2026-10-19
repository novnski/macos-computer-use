// Precise Accessibility scrolling and background menu commands (docs/features/ax-actions.md).
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { withActionImage } from "./action-image.js";
import { summaryInput } from "./activity.js";
import { actionOptions } from "./batch.js";

// macos_menu invoke and macos_press_key run without an ID when app is given; a placeholder that is
// no ID ("x") counts as none (docs/features/tool-loop.md, section 14).
export const appCommandObservationId = z
  .string()
  .max(64)
  .describe("Omit with app for a menu command or shortcut.");
export const appCommandRefusal =
  "observationId is the 36-character ID from macos_observe, an action result or a macos_screenshot captureId; for a menu command or a menu shortcut, pass app instead. Nothing was sent.";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
};
type Annotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};
export type AxActionToolContext = {
  invoke: (
    method: string,
    args?: Record<string, unknown>,
  ) => Promise<ToolResult>;
  outputSchema: z.ZodType;
  app: z.ZodString;
  observationId: z.ZodString;
  elementId: z.ZodString;
  mutation: Annotations;
  actionDescription: string;
};

export const scrollStrategies = [
  "auto",
  "scroll_to_visible",
  "make_rect_visible",
  "scroll_bar",
  "page_action",
] as const;

export function registerAxActionTools(
  server: McpServer,
  context: AxActionToolContext,
) {
  const { invoke, outputSchema, app, observationId, elementId, mutation } =
    context;
  server.registerTool(
    "macos_scroll_to",
    {
      title: "Scroll precisely through Accessibility",
      description: `${context.actionDescription} Accessibility scrolling without wheel events, activation or pointer movement. mode "reveal" scrolls the minimum needed to show elementId; "position" sets the enclosing scroll area's scroll bars to exact fractions (0 = top/left, 1 = bottom/right); "page" moves by one visible extent per page. Returns the scroll bar values and visible rectangle before and after. Use macos_scroll for apps without accessible scroll areas (approximate).`,
      inputSchema: z
        .object({
          observationId,
          ...actionOptions,
          elementId: elementId.describe(
            "reveal: the element to bring into view. position/page: the scroll area or any element inside it.",
          ),
          mode: z.enum(["reveal", "position", "page"]),
          vertical: z.number().min(0).max(1).optional(),
          horizontal: z.number().min(0).max(1).optional(),
          direction: z.enum(["up", "down", "left", "right"]).optional(),
          pages: z.number().int().min(1).max(50).optional(),
          strategy: z
            .enum(scrollStrategies)
            .default("auto")
            .describe(
              "auto picks AXScrollToVisible, then AppKit's visible-rectangle attribute, then the scroll bar (reveal), or the scroll bar then the page action (page).",
            ),
          ...summaryInput,
        })
        .refine(
          (v) =>
            v.mode === "reveal" ||
            (v.mode === "position"
              ? v.vertical !== undefined || v.horizontal !== undefined
              : v.direction !== undefined),
          "position needs vertical and/or horizontal; page needs direction",
        ),
      outputSchema,
      // Scrolls a view without changing content; page mode moves further on each call.
      annotations: {
        ...mutation,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    ({ elementId: target, ...args }) =>
      invoke("act", {
        ...args,
        targetElementId: target,
        operation: "scroll_to",
      }),
  );
  server.registerTool(
    "macos_menu",
    {
      title: "List or invoke app menu commands",
      description:
        'action "list" returns a bounded tree of the app\'s menu bar (path, enabled, shortcut, checked) without opening menus; the Apple menu and Services are omitted. action "invoke" presses one command by exact title path (e.g. ["File","Export…"]) through Accessibility, in the background without activating the app or showing the menu. Reports dispatched, not verified. A background app validates menus without a key window, so commands that act on its focused content (Copy, Paste, Undo...) report disabled and are refused with menu_item_disabled.',
      inputSchema: z
        .object({
          action: z.enum(["list", "invoke"]),
          app: app
            .optional()
            .describe("The app (invoke: instead of observationId)."),
          menu: z
            .string()
            .min(1)
            .max(300)
            .optional()
            .describe("list: only this top-level menu."),
          depth: z.number().int().min(1).max(6).optional(),
          limit: z.number().int().min(1).max(2000).optional(),
          observationId: appCommandObservationId.optional(),
          path: z
            .array(z.string().min(1).max(300))
            .min(1)
            .max(8)
            .optional()
            .describe("invoke: exact titles from the top-level menu down."),
          ...actionOptions,
          includeScreenshot: z.boolean().optional(),
          ...summaryInput,
        })
        .refine(
          (v) =>
            v.action === "list"
              ? v.app !== undefined
              : v.path !== undefined &&
                (v.observationId?.length === 36 || v.app !== undefined),
          `list needs app; invoke needs path, and ${appCommandRefusal}`,
        ),
      outputSchema,
      annotations: mutation,
    },
    (args) =>
      args.action === "list"
        ? invoke("menu", {
            app: args.app,
            menu: args.menu,
            depth: args.depth,
            limit: args.limit,
          })
        : withActionImage(
            invoke("act", {
              observationId: args.observationId,
              app: args.app,
              path: args.path,
              operation: "menu_invoke",
              expect: args.expect,
              settleMs: args.settleMs,
              summary: args.summary,
              includeScreenshot: args.includeScreenshot,
            }),
          ),
  );
}

type MenuRow = {
  path: string[];
  title: string;
  depth: number;
  enabled?: boolean;
  shortcut?: string;
  checked?: boolean;
  hasSubmenu: boolean;
};
/** Indented text for cua.getMenu(). */
export function formatMenu(result: Record<string, unknown>): string {
  const app = result.app as { name?: string; bundleId?: string } | undefined;
  const rows = (result.items as MenuRow[] | undefined) ?? [];
  const lines = rows.map(
    (row) =>
      `${"  ".repeat(row.depth)}${row.title}${row.hasSubmenu && row.depth > 0 ? " >" : ""}${row.shortcut ? `  ${row.shortcut}` : ""}${row.checked ? "  [checked]" : ""}${row.enabled === false ? "  [disabled]" : ""}`,
  );
  let text = `Menus of ${app?.name ?? "app"} (${app?.bundleId ?? ""})\n${lines.join("\n")}`;
  if (result.truncated)
    text += "\n[Menu tree truncated; pass {menu, depth} to narrow it.]";
  if (typeof result.validation === "string") text += `\n${result.validation}`;
  return text;
}
/** "File > Export…" or ["File", "Export…"] as an exact title path. */
export function menuPath(path: string | string[]): string[] {
  const parts = Array.isArray(path)
    ? path
    : path.split(">").map((part) => part.trim());
  if (
    parts.length === 0 ||
    parts.length > 8 ||
    parts.some((part) => typeof part !== "string" || part.length === 0)
  )
    throw new TypeError(
      'Expected a menu path such as "File > Export…" or ["File", "Export…"]',
    );
  return parts;
}
