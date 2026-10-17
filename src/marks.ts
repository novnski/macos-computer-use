// Set-of-marks capture, accessibility quality and possible distractions (docs/features/marks.md).
// Detection is native (native/MarkDetection.swift, native/Marks.swift, native/AXQuality.swift,
// native/Distractions.swift); this file holds the MCP options and the compact text form.
import { z } from "zod/v4";

type Box = { x: number; y: number; width: number; height: number };

export const marksOptionsSchema = z
  .union([
    z.boolean(),
    z.object({
      maxMarks: z.number().int().min(1).max(500).optional(),
      minSize: z
        .number()
        .min(4)
        .max(200)
        .optional()
        .describe("Smallest shape side in points (default 8)."),
      sources: z
        .array(z.enum(["ax", "text", "shapes"]))
        .min(1)
        .optional(),
      annotate: z
        .boolean()
        .optional()
        .describe("false: mark list only, no image."),
      level: z.enum(["auto", "fast", "accurate"]).optional(),
      timeoutMs: z.number().int().min(1000).max(60000).optional(),
    }),
  ])
  .describe(
    "Set-of-marks for apps with little accessibility: numbered boxes from AX, on-device OCR and shape detection, drawn on the window image; macos_click takes markId. true or options.",
  );

export const markIdSchema = z
  .union([
    z.string().regex(/^m?[1-9][0-9]{0,3}$/),
    z.number().int().min(1).max(9999),
  ])
  .describe(
    'Mark id ("m3", or 3 for image badge 3) from macos_observe with marks and the same observationId; clicks its element or centre if the window is unchanged.',
  );

export type Mark = {
  id: string;
  kind: string;
  label?: string;
  near?: string;
  bounds: Box;
  sources: string[];
  elementId?: string;
  confidence?: number;
};
export type MarksData = {
  count: number;
  total: number;
  truncated: boolean;
  textLevel?: string;
  textLevelReason?: string;
  blankCapture?: boolean;
  items: Mark[];
  possibleDistraction?: { markIds: string[]; note: string };
  timings?: Record<string, number>;
};
export type AXQualityData = {
  level: "rich" | "sparse" | "empty";
  route: "ax" | "marks" | "pixels";
  routeBasis?: string;
  nodes: number;
  interactive: number;
  labeled: number;
  text: number;
  coverage: number;
  opaque: number;
  reason?: string;
  truncated?: boolean;
  marksWhereAXIsBlind?: number;
};
export type Distraction = {
  kind: "foreign_window" | "in_app_window" | "in_content_overlay";
  ownerName: string;
  ownerPid: number;
  windowId?: number | null;
  elementId?: string;
  title?: string;
  text?: string;
  buttons?: string[];
  buttonElementIds?: string[];
  systemLookalike?: boolean;
  appearedAfterLastAction?: boolean;
  overlapsTarget?: boolean;
  note: string;
};

const box = (b: Box) =>
  `@${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}`;

/** One line: the level, the route and the metrics behind them. */
export function axQualityLine(quality: AXQualityData): string {
  const route =
    quality.route === "ax"
      ? "use element ids"
      : quality.route === "marks"
        ? "use macos_observe marks (or text 'ocr')"
        : "use screenshot, zoom and coordinates";
  return `axQuality ${quality.level} → ${quality.route} (${route}): ${quality.labeled}/${quality.interactive} labeled controls, ${quality.text} text, coverage ${Math.round(quality.coverage * 100)}%, opaque ${Math.round(quality.opaque * 100)}%${quality.marksWhereAXIsBlind !== undefined ? `, ${quality.marksWhereAXIsBlind} marks where AX is blind` : ""}${quality.truncated ? ", truncated" : ""}`;
}

/** The mark list: one line per mark, ids usable as macos_click markId. */
export function marksLines(marks: MarksData): string[] {
  const flags = `${marks.truncated ? `, ${marks.total} found, truncated` : ""}${marks.blankCapture ? ", blank capture" : ""}`;
  const lines = [
    `marks (${marks.count}${flags}; text ${marks.textLevel ?? "?"}; image badge n = markId m<n>; macos_click markId):`,
  ];
  for (const mark of marks.items) {
    let line = `[${mark.id}] ${mark.kind}`;
    if (mark.label) line += ` ${JSON.stringify(mark.label)}`;
    if (mark.near) line += ` near=${JSON.stringify(mark.near)}`;
    line += ` ${box(mark.bounds)} ${mark.sources.join("+")}`;
    if (mark.elementId !== undefined) line += ` element=${mark.elementId}`;
    lines.push(line);
  }
  if (marks.textLevelReason) lines.push(`[${marks.textLevelReason}]`);
  if (marks.possibleDistraction)
    lines.push(
      `[${marks.possibleDistraction.note} Marks: ${marks.possibleDistraction.markIds.join(", ")}]`,
    );
  return lines;
}

/** Possible distractions: never blocking, always worth a second look. */
export function distractionLines(list: Distraction[]): string[] {
  if (!list.length) return [];
  return [
    `possible distractions (${list.length}; not blocking):`,
    ...list.map((item) => {
      const where =
        item.kind === "in_content_overlay"
          ? `element ${item.elementId}`
          : `window ${item.windowId ?? "?"}`;
      const buttons = item.buttons?.length
        ? ` buttons=${item.buttons.map((name) => JSON.stringify(name)).join(",")}`
        : "";
      const ids = item.buttonElementIds?.length
        ? ` elementIds=${item.buttonElementIds.join(",")}`
        : "";
      const title = item.title ? ` ${JSON.stringify(item.title)}` : "";
      return `- ${item.kind}${title} (${item.ownerName} pid=${item.ownerPid}, ${where})${buttons}${ids} ${item.note}`;
    }),
  ];
}

/** What `cua` getMarks() returns: marks in the pixels of the (annotated) screenshot. */
export function cuaMarks(state: {
  app: { name: string };
  marks: MarksData & {
    capture: {
      windowId: number;
      bounds: Box;
      imageWidth: number;
      imageHeight: number;
    };
  };
  axQuality?: AXQualityData;
  distractions?: Distraction[];
}) {
  const capture = state.marks.capture;
  const sx = capture.imageWidth / capture.bounds.width;
  const sy = capture.imageHeight / capture.bounds.height;
  const round = (value: number) => Math.round(value * 10) / 10;
  const points = new Map<string, [number, number]>();
  const elements = new Map<string, string>();
  const marks = state.marks.items.map((mark) => {
    const bounds: [number, number, number, number] = [
      round((mark.bounds.x - capture.bounds.x) * sx),
      round((mark.bounds.y - capture.bounds.y) * sy),
      round(mark.bounds.width * sx),
      round(mark.bounds.height * sy),
    ];
    const center: [number, number] = [
      round(bounds[0] + bounds[2] / 2),
      round(bounds[1] + bounds[3] / 2),
    ];
    points.set(mark.id, center);
    if (mark.elementId !== undefined) elements.set(mark.id, mark.elementId);
    return {
      id: mark.id,
      kind: mark.kind,
      ...(mark.label ? { label: mark.label } : {}),
      ...(mark.near ? { near: mark.near } : {}),
      bounds,
      center,
      sources: mark.sources,
      ...(mark.elementId !== undefined
        ? { elementIndex: Number(mark.elementId) }
        : {}),
    };
  });
  const result = {
    windowId: capture.windowId,
    coordinateSpace: "screenshot-pixels" as const,
    marks,
    truncated: state.marks.truncated,
    textLevel: state.marks.textLevel,
    ...(state.axQuality ? { axQuality: state.axQuality } : {}),
    ...(state.distractions ? { distractions: state.distractions } : {}),
    ...(state.marks.possibleDistraction
      ? { possibleDistraction: state.marks.possibleDistraction }
      : {}),
    timings: state.marks.timings,
  };
  const rows = marks.map(
    (mark) =>
      `[${mark.id}] ${mark.kind}${mark.label ? ` ${JSON.stringify(mark.label)}` : ""}${mark.near ? ` near=${JSON.stringify(mark.near)}` : ""} (${mark.bounds.join(",")})`,
  );
  const text = [
    `Marks in ${state.app.name} window ${capture.windowId} (${marks.length}${result.truncated ? ", truncated" : ""}; screenshot pixels; click("m<n>") for badge n):`,
    ...rows,
    ...(state.axQuality ? [axQualityLine(state.axQuality)] : []),
    ...(state.distractions ? distractionLines(state.distractions) : []),
    ...(state.marks.possibleDistraction
      ? [`[${state.marks.possibleDistraction.note}]`]
      : []),
  ].join("\n");
  return { result, points, elements, text };
}
