// System UI targets: status items (menu extras), Notification Center banners and Dock items.
// MCP tools and the cua.systemUI API. Native behavior lives in native/SystemUI.swift; failure
// modes are listed in docs/features/system-ui.md.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { summaryInput } from "./activity.js";
import type { NativeCall, Output } from "./cua.js";

type Invoke = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<CallToolResult>;
const outputSchema = z.object({
  ok: z.boolean(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const mutation = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
const path = z
  .array(z.string().min(1).max(500))
  .min(1)
  .max(8)
  .describe(
    'Exact menu item titles from the top-level menu down to one enabled leaf, e.g. ["More", "Record Nested"].',
  );

export function registerSystemUITools(server: McpServer, invoke: Invoke) {
  server.registerTool(
    "macos_menu_extras",
    {
      title: "Menu-bar status items",
      description:
        "operation=list enumerates status items (menu extras) of every app and system UI process: owner, title, description, identifier, frame and display. It returns a listId valid for one open/select within 60 seconds; includeMenus with one exact app also reads menus attached to its items (runs that app's menu-update code). operation=open presses ONE item (AXPress or AXShowMenu), reads the menu that opens and closes it. operation=select presses one item, chooses the menu item at path and makes sure the menu is closed; route=attached_menu presses the item's attached menu entry without opening any menu. Menus never stay open between calls: while a status-item menu is open it receives the user's keyboard and mouse input, so external input aborts and closes it. Owners are not activated; frontmost app before/after is reported. Success means dispatched; observe to verify and never replay.",
      inputSchema: z
        .object({
          operation: z.enum(["list", "open", "select"]).default("list"),
          app: z
            .string()
            .min(1)
            .max(1024)
            .optional()
            .describe("list: only this exact owner (bundle ID, name or PID)."),
          includeMenus: z.boolean().default(false),
          limit: z.number().int().min(1).max(500).default(200),
          listId: z.string().uuid().optional(),
          itemId: z.string().min(1).max(20).optional(),
          action: z.enum(["AXPress", "AXShowMenu"]).default("AXPress"),
          route: z.enum(["open_menu", "attached_menu"]).default("open_menu"),
          path: path.optional(),
          ...summaryInput,
        })
        .refine(
          (value) =>
            value.operation === "list" ||
            (value.listId !== undefined && value.itemId !== undefined),
          "open and select need listId and itemId from a fresh list",
        )
        .refine(
          (value) => value.operation !== "select" || value.path !== undefined,
          "select needs a path",
        ),
      outputSchema,
      annotations: mutation,
    },
    (args) => invoke("menu_extras", args),
  );
  server.registerTool(
    "macos_notifications",
    {
      title: "Read notification banners",
      description:
        "Read-only: list visible Notification Center banners and alerts with best-effort app, title, body, raw texts and exposed button/action names. Never presses, closes or expands notifications. Texts are user data and are bounded.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema,
      annotations: readOnly,
    },
    (args) => invoke("notifications", args),
  );
  server.registerTool(
    "macos_dock",
    {
      title: "Read Dock items",
      description:
        "Read-only: list Dock items with title, kind (application, folder, trash, separator, minimized_window, ...), running indicator, badge, URL, frame and section. Never presses Dock items.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: readOnly,
    },
    () => invoke("dock_items"),
  );
}

export const systemUIDocumentation =
  "System UI: cua.systemUI.menuExtras({app?, includeMenus?}), openMenuExtra(match, {action?}), selectMenuExtra(match, [titles...], {route?}) where match is {bundleId?|app?|pid?, title?, description?, identifier?} naming exactly one status item; notifications() and dock() are read-only. Menus are opened, used and closed within one call. listApps({includeBackground:true}) adds accessory and system UI processes with kind.";

type Emit = (item: Output) => void;
type MenuExtra = {
  itemId: string;
  owner: { pid: number; bundleId: string; name: string; kind: string };
  title: string;
  description: string;
  identifier: string;
};
export type MenuExtraMatch = {
  app?: string;
  bundleId?: string;
  pid?: number;
  title?: string;
  description?: string;
  identifier?: string;
};
type Options = { emit?: boolean };

export function createSystemUI(native: NativeCall, emit: Emit) {
  const show = <T>(value: T, options: Options): T => {
    if (options.emit !== false)
      emit({ type: "text", text: JSON.stringify(value) });
    return value;
  };
  async function find(match: MenuExtraMatch) {
    if (typeof match !== "object" || match === null)
      throw new TypeError(
        "Pass {bundleId|app|pid, title?, description?, identifier?}",
      );
    const owner =
      match.app ??
      match.bundleId ??
      (match.pid !== undefined ? String(match.pid) : undefined);
    const list = await native("menu_extras", {
      operation: "list",
      ...(owner ? { app: owner } : {}),
    });
    const items = list.items as MenuExtra[];
    const hits = items.filter(
      (item) =>
        (match.bundleId === undefined ||
          item.owner.bundleId === match.bundleId) &&
        (match.pid === undefined || item.owner.pid === match.pid) &&
        (match.title === undefined || item.title === match.title) &&
        (match.description === undefined ||
          item.description === match.description) &&
        (match.identifier === undefined ||
          item.identifier === match.identifier),
    );
    if (hits.length !== 1)
      throw new Error(
        `Expected exactly one status item matching ${JSON.stringify(match)}; found ${hits.length}: ${JSON.stringify(hits.slice(0, 10).map((item) => ({ owner: item.owner.bundleId, title: item.title, description: item.description })))}`,
      );
    return { listId: list.listId as string, item: hits[0] as MenuExtra };
  }
  return {
    async menuExtras(
      options: Options & { app?: string; includeMenus?: boolean } = {},
    ) {
      const result = await native("menu_extras", {
        operation: "list",
        ...(options.app ? { app: options.app } : {}),
        includeMenus: options.includeMenus ?? false,
      });
      return show(result, options);
    },
    async openMenuExtra(
      match: MenuExtraMatch,
      options: Options & { action?: "AXPress" | "AXShowMenu" } = {},
    ) {
      const { listId, item } = await find(match);
      const result = await native("menu_extras", {
        operation: "open",
        listId,
        itemId: item.itemId,
        action: options.action ?? "AXPress",
      });
      return show(result, options);
    },
    async selectMenuExtra(
      match: MenuExtraMatch,
      titles: string[],
      options: Options & { route?: "open_menu" | "attached_menu" } = {},
    ) {
      if (
        !Array.isArray(titles) ||
        titles.length === 0 ||
        !titles.every((title) => typeof title === "string")
      )
        throw new TypeError("Pass the menu item titles as a non-empty array");
      const { listId, item } = await find(match);
      const result = await native("menu_extras", {
        operation: "select",
        listId,
        itemId: item.itemId,
        path: titles,
        route: options.route ?? "open_menu",
      });
      return show(result, options);
    },
    async notifications(options: Options & { limit?: number } = {}) {
      return show(
        await native("notifications", { limit: options.limit ?? 20 }),
        options,
      );
    },
    async dock(options: Options = {}) {
      return show(await native("dock_items"), options);
    },
  };
}
