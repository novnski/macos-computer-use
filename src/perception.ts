// Perception budget (docs/features/perception-budget.md): returned-image size and format, zoom,
// compact observations, element search and tool profiles.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { type BlockerReport, formatBlockers } from "./blockers.js";
import {
  type AXQualityData,
  axQualityLine,
  type Distraction,
  distractionLines,
  type MarksData,
  marksLines,
} from "./marks.js";

/** Returned-image options. The worker scales and encodes; captures stay at full density. */
export const imageFields = {
  scale: z
    .number()
    .min(0.1)
    .max(1)
    .optional()
    .describe("Shrink further after the limits (0.1–1)."),
  maxLongEdge: z
    .number()
    .int()
    .min(64)
    .max(8192)
    .optional()
    .describe("Long-edge limit in px, default 1568."),
  maxPixels: z
    .number()
    .int()
    .min(4096)
    .max(40000000)
    .optional()
    .describe("Area limit in px, default 1150000."),
  format: z.enum(["png", "jpeg"]).optional().describe("Default png."),
  quality: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("JPEG quality, default 80."),
};
export const imageOptionsSchema = z
  .object(imageFields)
  .describe(
    "Returned image size/format; defaults fit every Claude model (1568 px, 1.15 MP, PNG).",
  );
export type ImageOptions = {
  scale?: number;
  maxLongEdge?: number;
  maxPixels?: number;
  format?: "png" | "jpeg";
  quality?: number;
};
const imageKeys = [
  "scale",
  "maxLongEdge",
  "maxPixels",
  "format",
  "quality",
] as const;
/** The image options present in a flat argument object, or undefined for the defaults. */
export function pickImageOptions(
  args: Record<string, unknown>,
): ImageOptions | undefined {
  const picked = Object.fromEntries(
    imageKeys.filter((key) => args[key] !== undefined).map((k) => [k, args[k]]),
  );
  return Object.keys(picked).length ? (picked as ImageOptions) : undefined;
}
export function withoutImageOptions<T extends Record<string, unknown>>(
  args: T,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(args).filter(
      ([key]) => !(imageKeys as readonly string[]).includes(key),
    ),
  );
}

type Box = { x: number; y: number; width: number; height: number };
export type ObservedElement = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  depth: number;
  secure?: boolean;
  parent?: string;
  bounds?: Box;
  enabled?: boolean;
  focused?: boolean;
  selectedTextRange?: { location: number; length: number };
};
type ObservedWindow = {
  windowId: number;
  title?: string;
  bounds?: { X: number; Y: number; Width: number; Height: number };
  onScreen?: boolean;
};
type OcrLine = {
  id: string;
  text: string;
  confidence: number;
  bounds: Box;
  words?: { id: string; text: string; bounds: Box }[];
};
export type ObservationData = {
  observationId: string;
  /** includeScreenshot whose image could not be paired: the tree alone (server.ts). */
  screenshotSkipped?: { code: string; message: string };
  app: { pid: number; bundleId: string; name: string };
  elements?: ObservedElement[];
  windows?: ObservedWindow[];
  truncated?: boolean;
  /** Reads the app did not answer (docs/features/worker-health.md, item 2). */
  appUnresponsive?: { timedOutReads: number; stopped: boolean };
  expiresInSeconds?: number;
  intervention?: {
    available?: boolean;
    requiresRequery?: boolean;
    quietRemainingMs?: number;
  };
  blockers?: BlockerReport | BlockerReport["blockers"];
  screenshot?: Record<string, unknown>;
  ocr?: {
    level?: string;
    lines?: OcrLine[];
    truncated?: boolean;
    blankCapture?: boolean;
    structure?: unknown;
  };
  axQuality?: AXQualityData;
  marks?: MarksData;
  distractions?: Distraction[];
};

// Elements an agent can act on directly. Windows and sheets stay as anchors so the filtered
// tree keeps its structure; everything else needs filter "all".
const anchorRoles = new Set([
  "AXApplication",
  "AXWindow",
  "AXSheet",
  "AXDrawer",
  "AXPopover",
  "AXMenuBar",
  "AXMenu",
]);
const controlRoles = new Set([
  "AXButton",
  "AXCheckBox",
  "AXRadioButton",
  "AXPopUpButton",
  "AXMenuButton",
  "AXComboBox",
  "AXTextField",
  "AXTextArea",
  "AXSearchField",
  "AXSlider",
  "AXIncrementor",
  "AXStepper",
  "AXLink",
  "AXMenuItem",
  "AXMenuBarItem",
  "AXDisclosureTriangle",
  "AXColorWell",
  "AXDateField",
  "AXRow",
  "AXTab",
  "AXDockItem",
]);
const controlActions = new Set([
  "AXPress",
  "AXConfirm",
  "AXPick",
  "AXIncrement",
  "AXDecrement",
  "AXOpen",
  "AXCancel",
]);
export function isInteractive(element: ObservedElement): boolean {
  return (
    anchorRoles.has(element.role) ||
    controlRoles.has(element.role) ||
    element.actions.some((action) => controlActions.has(action)) ||
    element.focused === true
  );
}

const round = (value: number) => Math.round(value * 10) / 10;
const box = (x: number, y: number, width: number, height: number) =>
  `@${Math.round(x)},${Math.round(y)} ${Math.round(width)}x${Math.round(height)}`;
const maxTextValue = 500;
function quoted(text: string) {
  return text.length > maxTextValue
    ? `${JSON.stringify(text.slice(0, maxTextValue))}…(+${text.length - maxTextValue} chars)`
    : JSON.stringify(text);
}
/** One element per line: id, role, title, description, value, actions, bounds, flags. */
export function elementLine(element: ObservedElement, depth = element.depth) {
  let line = `${"  ".repeat(depth)}[${element.elementId}] ${element.role}`;
  if (element.title) line += ` ${quoted(element.title)}`;
  if (element.description) line += ` desc=${quoted(element.description)}`;
  if (element.value) line += ` value=${quoted(element.value)}`;
  if (element.actions.length) line += ` actions=${element.actions.join(",")}`;
  const b = element.bounds;
  if (b) line += ` ${box(b.x, b.y, b.width, b.height)}`;
  if (element.enabled === false) line += " disabled";
  if (element.focused) line += " focused";
  if (element.secure) line += " secure";
  if (element.selectedTextRange)
    line += ` selection=${element.selectedTextRange.location}+${element.selectedTextRange.length}`;
  return line;
}
/**
 * The elements an action's successor observation adds (a window, sheet or menu the action
 * opened, the newly focused element; docs/features/tool-loop.md, section 1), as observe's text
 * lines: controls and labelled text only, at most 40, with how many qualified. With
 * includeScreenshot the rows are the paired read's, the action's new elements first (section 15).
 */
export function successorList(rows: ObservedElement[]) {
  const listed = rows.filter(
    (row) =>
      isInteractive(row) ||
      ((row.role === "AXStaticText" || row.role === "AXHeading") &&
        Boolean(row.value || row.title)),
  );
  return {
    lines: listed.slice(0, 40).map((row) => elementLine(row)),
    total: listed.length,
  };
}
/** The JSON element without default-valued fields; depth is implied by parent. */
export function compactElement(element: ObservedElement) {
  const row: Record<string, unknown> = {
    elementId: element.elementId,
    role: element.role,
  };
  if (element.title) row.title = element.title;
  if (element.description) row.description = element.description;
  if (element.value) row.value = element.value;
  if (element.actions.length) row.actions = element.actions;
  if (element.parent !== undefined) row.parent = element.parent;
  if (element.bounds)
    row.bounds = {
      x: round(element.bounds.x),
      y: round(element.bounds.y),
      width: round(element.bounds.width),
      height: round(element.bounds.height),
    };
  if (element.enabled === false) row.enabled = false;
  if (element.focused) row.focused = true;
  if (element.secure) row.secure = true;
  if (element.selectedTextRange)
    row.selectedTextRange = element.selectedTextRange;
  return row;
}

function headerLines(data: ObservationData): string[] {
  const lines = [
    `${data.app.name} (${data.app.bundleId}, pid ${data.app.pid}) observationId=${data.observationId}: one action within ${data.expiresInSeconds ?? 60} s`,
  ];
  for (const window of data.windows ?? []) {
    const b = window.bounds;
    lines.push(
      `window ${window.windowId} ${JSON.stringify(window.title ?? "")}${b ? ` ${box(b.X, b.Y, b.Width, b.Height)}` : ""}${window.onScreen === false ? " offscreen" : ""}`,
    );
  }
  const shot = data.screenshot;
  if (shot && typeof shot.pixelWidth === "number") {
    const bounds = shot.bounds as Box | undefined;
    lines.push(
      `screenshot window ${shot.windowId}: ${shot.pixelWidth}x${shot.pixelHeight} ${shot.mimeType ?? ""} from ${shot.sourcePixelWidth ?? shot.pixelWidth}x${shot.sourcePixelHeight ?? shot.pixelHeight}; screen x = ${bounds ? round(bounds.x) : "?"} + px / ${shot.pixelsPerPoint}, y = ${bounds ? round(bounds.y) : "?"} + py / ${shot.pixelsPerPoint}`,
    );
  }
  // includeBlockers returns the blocker list itself; macos_blockers returns a whole report.
  if (data.blockers)
    lines.push(
      formatBlockers(
        Array.isArray(data.blockers)
          ? {
              target: data.app,
              blockers: data.blockers,
              blocked: data.blockers.some((item) => item.blocksTarget),
              checkedAt: "",
              windowNamesReadable: true,
            }
          : data.blockers,
      ),
    );
  if (data.distractions) lines.push(...distractionLines(data.distractions));
  if (data.axQuality) lines.push(axQualityLine(data.axQuality));
  return lines;
}
function statusLines(data: ObservationData): string[] {
  const lines: string[] = [];
  if (data.screenshotSkipped)
    lines.push(
      `[No screenshot: ${data.screenshotSkipped.code}. This observation is the tree alone; take macos_screenshot for pixels.]`,
    );
  if (data.appUnresponsive)
    lines.push(
      `[The app did not answer ${data.appUnresponsive.timedOutReads} Accessibility reads: the elements it did not answer are missing${data.appUnresponsive.stopped ? " and the read stopped" : ""}. It may be busy; wait, then observe again (macos_screenshot still shows it).]`,
    );
  else if (data.truncated)
    lines.push(
      "[Tree truncated by limit, depth or time; raise limit/depth or use macos_find.]",
    );
  if (data.intervention && data.intervention.available === false)
    lines.push("[App input monitor unavailable; actions are blocked.]");
  else if (data.intervention?.requiresRequery)
    lines.push(
      `[External input interrupted this app. Wait ${data.intervention.quietRemainingMs ?? 0} ms and observe again before acting.]`,
    );
  return lines;
}
function ocrLines(ocr: NonNullable<ObservationData["ocr"]>): string[] {
  const lines = ocr.lines ?? [];
  const flags = `${ocr.truncated ? ", truncated" : ""}${ocr.blankCapture ? ", blank capture" : ""}`;
  const out = [
    `OCR ${ocr.level ?? ""} (${lines.length} lines${flags}; screen points; ids are macos_click textIds):`,
  ];
  for (const line of lines) {
    const b = line.bounds;
    out.push(
      `[${line.id}] ${box(b.x, b.y, b.width, b.height)} ${line.confidence} ${quoted(line.text)}`,
    );
    for (const word of line.words ?? [])
      out.push(
        `  [${word.id}] ${box(word.bounds.x, word.bounds.y, word.bounds.width, word.bounds.height)} ${quoted(word.text)}`,
      );
  }
  if (ocr.structure) out.push("[Document structure: use format json.]");
  return out;
}
/** The compact text form of an observation, indented by depth among the shown elements. */
export function observationText(
  data: ObservationData,
  filter: "all" | "interactive" = "all",
): string {
  const all = data.elements ?? [];
  const lines = headerLines(data);
  if (filter === "interactive") {
    const byId = new Map(all.map((element) => [element.elementId, element]));
    const kept = new Set(
      all.filter(isInteractive).map((element) => element.elementId),
    );
    lines.push(`interactive elements (${kept.size} of ${all.length}):`);
    for (const element of all) {
      if (!kept.has(element.elementId)) continue;
      let depth = 0;
      for (
        let parent = element.parent;
        parent !== undefined;
        parent = byId.get(parent)?.parent
      )
        if (kept.has(parent)) depth++;
      lines.push(elementLine(element, depth));
    }
  } else for (const element of all) lines.push(elementLine(element));
  lines.push(...statusLines(data));
  if (data.ocr) lines.push(...ocrLines(data.ocr));
  if (data.marks) lines.push(...marksLines(data.marks));
  return lines.join("\n");
}

type ToolOutput = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; details?: Record<string, unknown> };
};
type ToolResult = {
  isError?: boolean;
  content: { type: "text"; text: string }[];
  structuredContent: ToolOutput;
};
type Invoke = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<ToolResult>;

/**
 * Models read `content`; programmatic clients parse `structuredContent`, which keeps the full
 * JSON contract (only `filter` narrows it). The image moves from the JSON into an image block.
 */
export function presentObservation(
  result: ToolResult,
  options: { format: "text" | "json"; filter: "all" | "interactive" },
) {
  if (result.isError || !result.structuredContent.data) return result;
  const raw = result.structuredContent.data as ObservationData &
    Record<string, unknown>;
  const { screenshot, ...rest } = raw;
  let image: { data: string; mimeType: string } | undefined;
  let metadata: Record<string, unknown> | undefined = screenshot;
  if (screenshot && typeof screenshot.data === "string") {
    const { data, ...other } = screenshot;
    image = { data: data as string, mimeType: String(other.mimeType) };
    metadata = other;
  }
  const elements =
    raw.elements &&
    (options.filter === "interactive"
      ? raw.elements.filter(isInteractive)
      : raw.elements);
  const data = {
    ...rest,
    ...(elements ? { elements } : {}),
    ...(metadata ? { screenshot: metadata } : {}),
  };
  const output = { ok: true, data };
  const text =
    options.format === "text"
      ? observationText({ ...raw, screenshot: metadata }, options.filter)
      : JSON.stringify({
          ok: true,
          data: {
            ...data,
            ...(elements ? { elements: elements.map(compactElement) } : {}),
          },
        });
  return {
    structuredContent: output,
    content: [
      { type: "text" as const, text },
      ...(image
        ? [
            {
              type: "image" as const,
              data: image.data,
              mimeType: image.mimeType,
            },
          ]
        : []),
    ],
  };
}

/**
 * macos_wait's text block: the wait's own fields as JSON, then its fresh observation in the
 * compact form (text, or JSON without default-valued fields). structuredContent is unchanged.
 */
export function waitText(
  data: Record<string, unknown>,
  format: "text" | "json",
): string {
  const { observation, ...wait } = data as Record<string, unknown> & {
    observation?: (ObservationData & Record<string, unknown>) | null;
  };
  if (!observation?.elements) return JSON.stringify({ ok: true, data });
  if (format === "json")
    return JSON.stringify({
      ok: true,
      data: {
        ...wait,
        observation: {
          ...observation,
          elements: observation.elements.map(compactElement),
        },
      },
    });
  return `${JSON.stringify({ ok: true, data: wait })}\nobservation:\n${observationText(observation)}`;
}

/** An image result: the image block plus its metadata (without the bytes) as text. */
export function presentImage(result: ToolResult) {
  if (result.isError || !result.structuredContent.data) return result;
  const { data, mimeType, ...metadata } = result.structuredContent.data;
  if (typeof data !== "string" || typeof mimeType !== "string") return result;
  return {
    content: [
      { type: "image" as const, data, mimeType },
      {
        type: "text" as const,
        text: JSON.stringify({ mimeType, ...metadata }),
      },
    ],
  };
}

const normalizedRole = (role: string) => role.toLowerCase().replace(/^ax/, "");
const findFields = {
  role: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Exact role, AX prefix optional: button, AXTextField."),
  title: z.string().min(1).max(1000).optional(),
  value: z.string().min(1).max(1000).optional(),
  text: z
    .string()
    .min(1)
    .max(1000)
    .optional()
    .describe("Substring of title, value or description."),
  interactive: z.boolean().default(false).describe("Only actionable elements."),
  limit: z.number().int().min(1).max(200).default(20),
  format: z.enum(["text", "json"]).default("text"),
};
export type FindQuery = {
  role?: string;
  title?: string;
  value?: string;
  text?: string;
  interactive?: boolean;
};
/** Case-insensitive substring matching; every given criterion must match. */
export function matchesQuery(element: ObservedElement, query: FindQuery) {
  const has = (field: string, wanted?: string) =>
    wanted === undefined || field.toLowerCase().includes(wanted.toLowerCase());
  return (
    (query.role === undefined ||
      normalizedRole(element.role) === normalizedRole(query.role)) &&
    has(element.title, query.title) &&
    has(element.value, query.value) &&
    (query.text === undefined ||
      [element.title, element.value, element.description].some((field) =>
        has(field, query.text),
      )) &&
    (!query.interactive || isInteractive(element))
  );
}
/** The nearest window or sheet title above an element, to tell equal matches apart. */
function container(
  element: ObservedElement,
  byId: Map<string, ObservedElement>,
) {
  for (
    let parent = element.parent && byId.get(element.parent);
    parent;
    parent = parent.parent ? byId.get(parent.parent) : undefined
  )
    if (parent.role === "AXWindow" || parent.role === "AXSheet")
      return `${parent.role === "AXSheet" ? "sheet" : "window"} ${JSON.stringify(parent.title)}`;
  return undefined;
}

export function registerPerceptionTools(
  server: McpServer,
  shared: {
    invoke: Invoke;
    app: z.ZodType<string>;
    outputSchema: z.ZodType;
    readOnly: Record<string, boolean>;
  },
) {
  server.registerTool(
    "macos_find",
    {
      title: "Find accessibility elements",
      description:
        "Search a fresh observation of an app for elements by role, title, value or text (case-insensitive substrings). Returns up to limit matches with ids and a new observationId usable by macos_click and other actions, without returning the whole tree. truncated: the search did not cover the whole tree.",
      inputSchema: z
        .object({ app: shared.app, ...findFields })
        .refine(
          (v) =>
            v.role !== undefined ||
            v.title !== undefined ||
            v.value !== undefined ||
            v.text !== undefined,
          "Supply role, title, value or text to search; for the whole tree (or a first look) use macos_observe with filter interactive and a limit",
        ),
      outputSchema: shared.outputSchema,
      annotations: shared.readOnly,
    },
    async (args) => {
      const { app, limit, format, ...query } = args;
      const result = await shared.invoke("observe", {
        app,
        limit: 2000,
        depth: 30,
      });
      if (result.isError || !result.structuredContent.data) return result;
      const observed = result.structuredContent.data as ObservationData &
        Record<string, unknown>;
      const all = observed.elements ?? [];
      const matching = all.filter((element) => matchesQuery(element, query));
      const shown = matching.slice(0, limit);
      const { elements: _, ...rest } = observed;
      const output = {
        ok: true,
        data: {
          ...rest,
          searched: all.length,
          total: matching.length,
          matches: shown,
        },
      };
      let text: string;
      if (format === "json")
        text = JSON.stringify({
          ok: true,
          data: { ...output.data, matches: shown.map(compactElement) },
        });
      else {
        const byId = new Map(
          all.map((element) => [element.elementId, element]),
        );
        const lines = [
          `${observed.app.name} (${observed.app.bundleId}, pid ${observed.app.pid}) observationId=${observed.observationId}: one action within ${observed.expiresInSeconds ?? 60} s`,
          `${shown.length} of ${matching.length} matches in ${all.length} elements:`,
          ...shown.map((element) => {
            const where = container(element, byId);
            return `${elementLine(element, 0)}${where ? ` in ${where}` : ""}`;
          }),
          ...statusLines(observed),
          ...(observed.distractions
            ? distractionLines(observed.distractions)
            : []),
          ...(observed.axQuality ? [axQualityLine(observed.axQuality)] : []),
        ];
        text = lines.join("\n");
      }
      return {
        structuredContent: output,
        content: [{ type: "text" as const, text }],
      };
    },
  );

  const region = z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().finite().positive(),
      height: z.number().finite().positive(),
    })
    .optional();
  server.registerTool(
    "macos_zoom",
    {
      title: "Zoom into the last screenshot",
      description:
        "Return part of this session's last screenshot at up to full pixel density, without capturing again, to read small text. Give region in screen points or imageRegion in that screenshot's pixels. Coordinates for actions do not change. The pixels are from capturedAt; actedSince means an action ran after that capture.",
      inputSchema: z.object({
        region: region.describe("Screen points (the macos_click space)."),
        imageRegion: region.describe("Pixels of the last returned screenshot."),
        windowId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Refuse unless the last screenshot shows this window."),
        ...imageFields,
      }),
      annotations: shared.readOnly,
    },
    async (args) => {
      const image = pickImageOptions(args);
      const rest = withoutImageOptions(args);
      return presentImage(
        await shared.invoke("zoom", { ...rest, ...(image ? { image } : {}) }),
      );
    },
  );
}

/**
 * core (the default) holds what an agent needs on every task; everything else is reachable
 * through js (the cua API) or MACOS_COMPUTER_USE_TOOL_PROFILE=full. scripts/check-tool-budget.ts
 * keeps each profile within its size budget.
 */
export const toolProfiles = {
  core: [
    "js",
    "js_reset",
    "turn_ended",
    "macos_list_apps",
    "macos_start_app",
    // The only way to leave an app in front when the user's policy allows it (graders and users
    // read the frontmost window; docs/features/tool-loop.md, section 11n).
    "macos_activate_app",
    "macos_observe",
    "macos_find",
    "macos_screenshot",
    "macos_zoom",
    "macos_click",
    "macos_type_text",
    "macos_press_key",
    "macos_scroll",
    "macos_drag",
    "macos_menu",
    "macos_wait",
    "macos_batch",
  ],
  full: undefined,
  "js-only": ["js", "js_reset", "turn_ended"],
} as const satisfies Record<string, readonly string[] | undefined>;
export type ToolProfile = keyof typeof toolProfiles;

/**
 * MACOS_COMPUTER_USE_TOOL_PROFILE limits the published tools. Call before registering tools;
 * the returned function removes every tool outside the profile once all are registered. An
 * unknown profile throws instead of silently publishing everything.
 */
export function trackToolProfile(
  server: McpServer,
  value = process.env.MACOS_COMPUTER_USE_TOOL_PROFILE,
): () => ToolProfile {
  const profile = (value || "core") as ToolProfile;
  if (!Object.hasOwn(toolProfiles, profile))
    throw new Error(
      `MACOS_COMPUTER_USE_TOOL_PROFILE must be one of ${Object.keys(toolProfiles).join(", ")} (got ${JSON.stringify(value)})`,
    );
  const tools = new Map<string, { remove(): void }>();
  const register = server.registerTool.bind(server);
  server.registerTool = ((...args: Parameters<typeof register>) => {
    const tool = register(...args);
    tools.set(args[0], tool);
    return tool;
  }) as typeof server.registerTool;
  return () => {
    const allowed: readonly string[] | undefined = toolProfiles[profile];
    if (allowed)
      for (const [name, tool] of tools)
        if (!allowed.includes(name)) tool.remove();
    return profile;
  };
}
