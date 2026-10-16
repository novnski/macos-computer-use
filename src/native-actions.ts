// Typing safeguards, focused targets, hover, drag paths, quitting apps and background context
// menus (docs/features/native-actions.md).
import { execFileSync } from "node:child_process";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryInput } from "./activity.js";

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
export type NativeActionToolContext = {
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
  delivery: z.ZodType;
  leaseInput: Record<string, z.ZodType>;
  pointerRoute: z.ZodType;
};

export const focusedTarget = z
  .literal("focused")
  .optional()
  .describe(
    'Act on the app\'s AXFocusedUIElement (for canvas editors such as Pages and Keynote) instead of an element, text or point. Refused with no_focused_element when the app reports none; the result names the element in "focusedTarget".',
  );

/** Extra macos_type_text fields. */
export const typeTextOptions = {
  mode: z
    .enum(["insert", "replace"])
    .default("insert")
    .describe(
      "insert types at the caret (default). replace selects the field's whole content and replaces it; refused with would_replace_content when the field is not empty unless overwrite is true. The result's replaced.previousText holds up to 500 characters of the old content. Never applies to secure fields.",
    ),
  overwrite: z
    .boolean()
    .default(false)
    .describe("replace: allow replacing a non-empty field."),
  disableSubstitutions: z
    .boolean()
    .default(false)
    .describe(
      "Keep autocorrect, Text Replacement and smart quotes/dashes from changing the text: prefers Accessibility insertion (not subject to them), suspends the app's own substitution settings around the insert (restored afterwards, also after a crash) and reads the field back. A field that ends up different fails with substitutions_applied and the actual text.",
    ),
  target: focusedTarget,
  textRoute: z
    .enum(["auto", "accessibility", "keys", "value"])
    .default("auto")
    .describe(
      "auto picks Accessibility insertion in the background, keys in front. accessibility or keys forces one route; value sets the whole field value with the text at the caret (no typing, so no substitutions; rich editors lose formatting).",
    ),
};

/** `points` for macos_drag: a path of 2-20 points instead of x/y to to_x/to_y. */
export const dragPoints = z
  .array(z.object({ x: z.number().finite(), y: z.number().finite() }))
  .min(2)
  .max(20)
  .optional()
  .describe(
    "Drag along these screen points in order (2-20), instead of x/y to to_x/to_y. Every point must lie inside an observed window.",
  );

type DragArgs = {
  x?: number;
  y?: number;
  to_x?: number;
  to_y?: number;
  points?: { x: number; y: number }[];
};
export const dragRefinement = [
  (v: DragArgs) =>
    v.points !== undefined
      ? v.x === undefined &&
        v.y === undefined &&
        v.to_x === undefined &&
        v.to_y === undefined
      : v.x !== undefined &&
        v.y !== undefined &&
        v.to_x !== undefined &&
        v.to_y !== undefined,
  "Supply points, or x, y, to_x and to_y",
] as const;
/** Native drag arguments: points as [x, y] pairs. */
export function dragArgs<T extends DragArgs>(args: T): Record<string, unknown> {
  const { points, ...rest } = args;
  return points
    ? { ...rest, points: points.map((point) => [point.x, point.y]) }
    : rest;
}

/** PIDs of the processes running this server (and so the agent), which quitting must spare. */
export function ancestorPids(): number[] {
  const pids: number[] = [];
  let pid = process.pid;
  for (let depth = 0; pid > 1 && depth < 32; depth++) {
    pids.push(pid);
    try {
      pid = Number(
        execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
          encoding: "utf8",
        }).trim(),
      );
    } catch {
      break;
    }
  }
  return pids;
}

export function registerNativeActionTools(
  server: McpServer,
  context: NativeActionToolContext,
) {
  const {
    invoke,
    outputSchema,
    app,
    observationId,
    elementId,
    mutation,
    actionDescription,
    delivery,
    leaseInput,
    pointerRoute,
  } = context;
  server.registerTool(
    "macos_move",
    {
      title: "Hover without clicking",
      description: `${actionDescription} Moves the app's idea of the pointer to an element or point (hover: tool tips, hover menus, highlights) with per-process mouse-moved events; the real pointer never moves and nothing is clicked. Waits durationMs (default 1000) and reports app windows that appeared (help tags with their text). Background apps honour hover only where their views track the pointer while inactive (web content does; AppKit controls that track only in the key window do not), so verify with an observation; use foreground: "lease" when the user's policy allows. The hover state lingers until another move. Refused with hover_window_not_visible for windows on another Space or minimized.`,
      inputSchema: z
        .object({
          observationId,
          delivery,
          ...leaseInput,
          elementId: elementId.optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          durationMs: z.number().int().min(0).max(10000).optional(),
          pointerRoute,
          ...summaryInput,
        })
        .refine(
          (v) =>
            v.elementId !== undefined ||
            (v.x !== undefined && v.y !== undefined),
          "Supply elementId, or x and y",
        ),
      outputSchema,
      // Hovering again at the same point changes nothing more.
      annotations: {
        ...mutation,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) => invoke("act", { ...args, operation: "move" }),
  );
  server.registerTool(
    "macos_context_menu",
    {
      title: "Open and use a context menu",
      description: `${actionDescription} Opens an element's or point's context menu in the background (AXShowMenu when the element lists it, else a routed right-click), returns its items, and either chooses the item at path (exact titles, submenus first) or closes it again. The menu is never left open. Fails with context_menu_not_shown when the app shows none.`,
      inputSchema: z
        .object({
          observationId,
          elementId: elementId.optional(),
          x: z.number().finite().optional(),
          y: z.number().finite().optional(),
          method: z.enum(["auto", "show_menu", "right_click"]).default("auto"),
          path: z
            .array(z.string().min(1).max(300))
            .min(1)
            .max(4)
            .optional()
            .describe("Item to choose; omit to only list the items."),
          ...summaryInput,
        })
        .refine(
          (v) =>
            v.elementId !== undefined ||
            (v.x !== undefined && v.y !== undefined),
          "Supply elementId, or x and y",
        ),
      outputSchema,
      annotations: mutation,
    },
    ({ method, ...args }) =>
      invoke("act", {
        ...args,
        menuMethod: method,
        delivery: "background",
        operation: "context_menu",
      }),
  );
  server.registerTool(
    "macos_quit_app",
    {
      title: "Quit an app",
      description:
        "Quit a running app gracefully in the background: its own Quit command through the menu (else a quit request). Waits timeoutMs (default 5000) for it to exit. A save prompt or other dialog fails with quit_blocked and the blockers report; nothing is answered or forced. force: true force-quits and discards unsaved work; use it only when the user asked. Refused for the app in front, system UI and the process running this agent.",
      inputSchema: z.object({
        app,
        force: z.boolean().default(false),
        timeoutMs: z.number().int().min(500).max(30000).default(5000),
        ...summaryInput,
      }),
      outputSchema,
      // Quitting may lose unsaved work; a second call finds nothing to quit.
      annotations: { ...mutation, idempotentHint: true, openWorldHint: false },
    },
    (args) => invoke("quit_app", { ...args, protectedPids: ancestorPids() }),
  );
}

/** cua typeText options (see typeTextOptions). */
export type TypeTextOptions = {
  mode?: "insert" | "replace";
  overwrite?: boolean;
  disableSubstitutions?: boolean;
  target?: "focused";
  textRoute?: "auto" | "accessibility" | "keys" | "value";
};
export const nativeActionsDocumentation = `Typing safeguards: typeText(text, {disableSubstitutions:true}) keeps autocorrect, Text Replacement and smart quotes/dashes out (Accessibility insertion, the app's substitution settings suspended and restored, read back; a changed field throws substitutions_applied). typeText(text, {mode:"replace"}) replaces a field's whole content and throws would_replace_content when it is not empty unless {overwrite:true}; it returns {replaced:{previousText}} (up to 500 characters). Secure fields are never written.
Focused target: click({focused:true}), typeText(text, {target:"focused"}), pressKey(key, {target:"focused"}) act on the app's focused element (canvas editors such as Pages and Keynote).
Pointer: drag([[x,y],[x,y],...]) follows a path of 2-20 points. hover(index | [x,y], {durationMs?}) moves only the app's idea of the pointer (no click, real pointer untouched) and returns windows that appeared, such as tool tips; background apps honour it only where their views track an inactive pointer. contextMenu(index | [x,y], {path?}) opens a context menu in the background, returns its items and chooses path or closes it.
quit({force?, timeoutMs?}) quits the app through its own Quit command; a save prompt throws quit_blocked with the blockers. force:true discards unsaved work; only when the user asked.`;
