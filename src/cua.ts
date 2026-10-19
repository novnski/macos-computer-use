import {
  activityDocumentation,
  type SummaryOption,
  summaryArg,
} from "./activity.js";
import { formatMenu, menuPath, type scrollStrategies } from "./ax-actions.js";
import { type BlockerReport, formatBlockers } from "./blockers.js";
import { BrowserAPI, type CellScope } from "./browser.js";
import { validateImage } from "./images.js";
import {
  type LeaseOptions,
  type LeaseReport,
  leaseArgs,
  leaseVideoDocumentation,
  type RecordOptions,
  recordArgs,
} from "./lease-video.js";
import { cuaMarks } from "./marks.js";
import {
  ancestorPids,
  nativeActionsDocumentation,
  type TypeTextOptions,
} from "./native-actions.js";
import { pngPixel } from "./png-pixel.js";
import {
  createStructuredActions,
  structuredActionsDocumentation,
} from "./structured-actions.js";
import { createSystemUI, systemUIDocumentation } from "./system-ui.js";
import { createTeach, teachDocumentation } from "./teach.js";
import {
  getLayout,
  topologyDocumentation,
  type WindowOperation,
  type WindowTarget,
  windowRequest,
} from "./topology.js";
import {
  describeWait,
  runWait,
  type WaitCondition,
  type WaitOptions,
  waitDocumentation,
} from "./waits.js";
import { createWorkflows, workflowDocumentation } from "./workflows.js";

export type NativeCall = (
  method: string,
  args?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
/**
 * `kind` marks what a failed cell leaves out or sums up (src/repl-worker.ts): an app state's text,
 * and an action that was sent. It never reaches the client.
 */
export type Output =
  | { type: "text"; text: string; kind?: "state" | "action" }
  | { type: "image"; data: string; mimeType: string };
/**
 * An element index: the [n] number of getAXState() output, which is the same number as a
 * macos_observe or macos_find elementId in this session (js calls go through the session's own
 * worker), as a number or a string of digits (smoke-2 95575366 passed "195").
 */
function elementIndex(value: unknown): number {
  const index =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value)
      : value;
  if (!Number.isInteger(index))
    throw new TypeError(
      `Expected an element index: the [n] number from getAXState(), the same as a macos_observe or macos_find elementId (195 or "195"), or [x, y]; got ${JSON.stringify(value)}. Nothing was sent.`,
    );
  return index as number;
}
type Emit = (item: Output) => void;
type Options = { emit?: boolean; disableDiffing?: boolean };
/** Returned-image options (docs/features/perception-budget.md); the worker keeps full density. */
type ImageOptions = {
  scale?: number;
  maxLongEdge?: number;
  maxPixels?: number;
  format?: "png" | "jpeg";
  quality?: number;
};
type CaptureOptions = Options & ImageOptions & { windowId?: number };
function imageOptions(options: ImageOptions): ImageOptions | undefined {
  const picked = Object.fromEntries(
    (["scale", "maxLongEdge", "maxPixels", "format", "quality"] as const)
      .filter((key) => options[key] !== undefined)
      .map((key) => [key, options[key]]),
  );
  return Object.keys(picked).length ? (picked as ImageOptions) : undefined;
}
type Vec2 = [number, number];
type Element = {
  elementId: string;
  role: string;
  title: string;
  value: string;
  description: string;
  actions: string[];
  depth: number;
  bounds?: { x: number; y: number; width: number; height: number };
};
/** The same control in two reads: role, title, description, value and frame (within 1 pt). */
function sameControl(a: Element, b: Element) {
  const near = (x?: number, y?: number) =>
    x !== undefined && y !== undefined && Math.abs(x - y) <= 1;
  return (
    a.role === b.role &&
    a.title === b.title &&
    a.description === b.description &&
    a.value === b.value &&
    near(a.bounds?.x, b.bounds?.x) &&
    near(a.bounds?.y, b.bounds?.y) &&
    near(a.bounds?.width, b.bounds?.width) &&
    near(a.bounds?.height, b.bounds?.height)
  );
}
type Window = {
  windowId: number;
  title: string;
  bounds: { X: number; Y: number; Width: number; Height: number };
};
type Observation = {
  observationId: string;
  app: { pid: number; bundleId: string; name: string };
  elements: Element[];
  windows: Window[];
  truncated: boolean;
  intervention?: {
    available: boolean;
    requiresRequery: boolean;
    quietRemainingMs: number;
  };
};
type PairedObservation = Observation & {
  screenshot: {
    data: string;
    mimeType: "image/png" | "image/jpeg";
    windowId: number;
    pixelWidth: number;
    pixelHeight: number;
    bounds: { width: number; height: number };
  };
};
type Box = { x: number; y: number; width: number; height: number };
type TextObservation = Observation & {
  ocr: {
    level: string;
    capture: {
      windowId: number;
      bounds: Box;
      pixelWidth: number;
      pixelHeight: number;
      /** The pixel space of the request's image options (the app's screenshot space). */
      imageWidth?: number;
      imageHeight?: number;
    };
    lines: {
      id: string;
      text: string;
      confidence: number;
      bounds: Box;
      words?: { id: string; text: string; bounds: Box }[];
    }[];
    truncated: boolean;
    blankCapture: boolean;
    structure?: Record<string, unknown>;
    timings: Record<string, number>;
  };
};
type ReadTextOptions = CaptureOptions & {
  level?: "fast" | "accurate";
  languages?: string[];
  languageCorrection?: boolean;
  minConfidence?: number;
  /** [x, y, width, height] in screenshot pixels. */
  region?: [number, number, number, number];
  includeWords?: boolean;
  structure?: boolean;
  maxLines?: number;
  maxChars?: number;
  minTextHeight?: number;
  timeoutMs?: number;
};
type ActionOptions = LeaseOptions & SummaryOption;
type ClickOptions = ActionOptions & {
  mouseButton?: "left" | "right" | "middle" | "l" | "r" | "m";
  clickCount?: number;
  key?: string;
  durationMs?: number;
};
const aliases: Record<string, string> = {
  l: "left",
  r: "right",
  m: "middle",
  u: "up",
  d: "down",
};

export const documentation = `Computer Use: persistent JavaScript with native macOS apps.
Start with await cua.getState() or let app = await cua.getApp("App name or bundle ID").
App methods (an element index is the [n] number of getAXState(), the same as a macos_observe or macos_find elementId): getAXState({emit?, disableDiffing?}), getScreenshot({emit?, windowId?, ...image}), getAXStateAndScreenshot({emit?, disableDiffing?, windowId?, ...image}), getPixel(x, y) ({r, g, b, a, hex} at screenshot pixel x, y), zoom([x,y,w,h], {emit?, ...image}), readText({emit?, windowId?, level?, languages?, languageCorrection?, minConfidence?, region?, includeWords?, structure?, maxLines?}), click(elementIndex | [x,y] | textId, {mouseButton?, clickCount?, key?, durationMs?}), drag([x,y], [x,y]), scroll(elementIndex | [x,y], direction, pages?), selectText(index,text,{prefix?,suffix?,selectionType?}), setValue(index,value) (a slider takes a number), performSecondaryAction(index,action), typeText(text), pressKey(key,{durationMs?}), paste(text,{format?:"text"|"md"|"html"}), getBlockers({emit?}) (sheets, alerts, modal windows and security/permission dialogs; actions on a blocked window throw blocked_by_modal, security UI throws security_dialog_protected and must be left to the user).
Precise scrolling without wheel events: scrollIntoView(index), scrollTo(index, {vertical?, horizontal?}) with 0-1 fractions, scrollPage(index, direction, pages?); each returns the positions before and after. Menus: getMenu({menu?, depth?}) lists commands with shortcuts and enabled state; invokeMenu("File > Export…") presses one in the background. Background apps report window commands (Copy, Paste, Undo) disabled; pressKey uses a matching enabled menu command.
Observations emit automatically; pass {emit:false} to read without emitting. Use nodeRepl.write(value) for other output and nodeRepl.emitImage(bytes) for images. Variables persist until js_reset; top-level let, const and class may be declared again in later cells.
Native screenshot reads validate the app state and exact window around a fresh capture. If the UI changes during the read, no paired image is returned; read again. A failed capture invalidates the previous image's coordinates; element and key actions still work.
Image options (...image): {maxLongEdge?, maxPixels?, scale?, format?:"png"|"jpeg", quality?}; defaults 1568 px long edge, 1.15 MP, PNG, which every Claude model accepts unchanged. zoom([x,y,w,h]) returns that region of the last screenshot (in its pixels) at up to full density without capturing again; it does not change the coordinate space.
Input defaults to background delivery and never warps the real mouse. A target can still raise its windows while another app remains frontmost; background delivery does not guarantee window stacking order. app.activate() explicitly requests foreground mode. app.background() returns to background delivery without raising or hiding windows.
readText() runs on-device Vision OCR on a validated full-density window capture (no image is emitted) and returns lines with ids and bounds in the pixels of the app's screenshots (same size options); click(line.id) clicks its centre. OCR can misread, so verify with a fresh read.
getMarks({emit?, windowId?, maxMarks?, minSize?, sources?, annotate?, level?, ...image}) is for apps with little accessibility (state's axQuality sparse or empty): it emits the window image with numbered boxes from AX, OCR and on-device shape detection and returns marks with ids, bounds and centres in that image's pixels; click("m3") clicks badge 3.
Native coordinate inputs use the latest window screenshot's pixels (window-relative points before the first screenshot); use numeric AX indices when available. Refresh the screenshot after resizing a window. Verify with getAXState after acting. App-specific unsupported operations throw; never assume a dispatch completed the user's task.
The menu-bar item shows active/paused state and lets the user pause or stop. A separate visual cursor is click-through and never captures the hardware pointer.
${topologyDocumentation}
${systemUIDocumentation}
${waitDocumentation}
${leaseVideoDocumentation}
${nativeActionsDocumentation}
${activityDocumentation}
${workflowDocumentation}
${teachDocumentation}
${structuredActionsDocumentation}`;

export class NativeApp {
  private observed?: Observation;
  private previousLines?: string[];
  private requiresFreshScreenshot = false;
  private imageSpace?: {
    windowId: number;
    width: number;
    height: number;
    windowWidth: number;
    windowHeight: number;
    stateSignature: string;
    layoutSignature: string;
  };
  /** Input sent through this app since the latest screenshot (section 11ac). */
  private inputSinceImage = false;
  /** The latest screenshot's image options: readText reports in the same pixel space. */
  private imageOptions?: ImageOptions;
  /** The latest screenshot itself (not getMarks' annotated image), for getPixel. */
  private lastImage?: { bytes: Uint8Array; mimeType: string };
  private delivery: "background" | "foreground" = "background";
  /** The last action's foreground lease report, when it was called with {foreground:"lease"}. */
  lastLease?: LeaseReport;
  private textSpace?: {
    space: NativeApp["imageSpace"];
    points: Map<string, Vec2>;
    /** Marks that came from AX click through their element (getMarks). */
    elements?: Map<string, string>;
  };

  constructor(
    private readonly identity: string,
    private readonly native: NativeCall,
    private readonly emit: Emit,
  ) {}

  private async observe(acknowledgeIntervention = true): Promise<Observation> {
    this.observed = (await this.native("observe", {
      app: this.identity,
      acknowledgeIntervention,
    })) as unknown as Observation;
    return this.observed;
  }
  async getAXState(options: Options = {}): Promise<string> {
    const state = await this.observe();
    return this.formatState(state, options);
  }
  private formatState(state: Observation, options: Options): string {
    const lines = state.elements.map(
      (item) =>
        `${"  ".repeat(item.depth)}[${item.elementId}] ${item.role}${item.title ? ` ${JSON.stringify(item.title)}` : ""}${item.description ? ` description=${JSON.stringify(item.description)}` : ""}${item.value ? ` value=${JSON.stringify(item.value)}` : ""}${item.actions.length ? ` actions=${item.actions.join(",")}` : ""}`,
    );
    let text: string;
    if (this.previousLines && !options.disableDiffing) {
      const before = new Set(this.previousLines);
      const after = new Set(lines);
      const removed = this.previousLines
        .filter((line) => !after.has(line))
        .map((line) => `- ${line}`);
      const added = lines
        .filter((line) => !before.has(line))
        .map((line) => `+ ${line}`);
      text =
        removed.length || added.length
          ? `Accessibility changes for ${state.app.name}:\n${[...removed, ...added].join("\n")}`
          : `No accessibility changes for ${state.app.name}.`;
    } else
      text = `${state.app.name} (${state.app.bundleId})\n${lines.join("\n")}`;
    if (state.truncated)
      text +=
        "\n[Tree truncated; use a more specific observation or screenshot.]";
    if (state.intervention && !state.intervention.available)
      text += "\n[App input monitor unavailable; actions are blocked.]";
    else if (state.intervention?.requiresRequery)
      text += `\n[External input interrupted this app. Wait ${state.intervention.quietRemainingMs} ms and read its state again before acting.]`;
    this.previousLines = lines;
    if (options.emit !== false)
      this.emit({ type: "text", text, kind: "state" });
    return text;
  }
  private async capture(options: CaptureOptions) {
    try {
      const requested = imageOptions(options);
      const state = (await this.native("observe_with_screenshot", {
        app: this.identity,
        windowId: options.windowId,
        ...(requested ? { image: requested } : {}),
      })) as unknown as PairedObservation;
      const result = state.screenshot;
      if (
        typeof result?.data !== "string" ||
        (result.mimeType !== "image/png" && result.mimeType !== "image/jpeg")
      )
        throw new Error("Screenshot unavailable");
      const image = Buffer.from(result.data, "base64");
      let info: ReturnType<typeof validateImage> | undefined;
      try {
        info = validateImage(image);
      } catch {}
      if (
        info?.mimeType !== result.mimeType ||
        info.width !== result.pixelWidth ||
        info.height !== result.pixelHeight
      )
        throw new Error(
          "Screenshot geometry does not match its capture metadata",
        );
      this.observed = state;
      this.imageOptions = requested;
      this.imageSpace = {
        windowId: result.windowId,
        width: result.pixelWidth,
        height: result.pixelHeight,
        windowWidth: result.bounds.width,
        windowHeight: result.bounds.height,
        stateSignature: this.stateSignature(state),
        layoutSignature: this.layoutSignature(state),
      };
      this.requiresFreshScreenshot = false;
      this.inputSinceImage = false;
      this.lastImage = {
        bytes: new Uint8Array(image),
        mimeType: result.mimeType,
      };
      return { state, result, bytes: new Uint8Array(image) };
    } catch (error) {
      this.lastImage = undefined;
      this.requiresFreshScreenshot = this.imageSpace !== undefined;
      throw error;
    }
  }
  async getScreenshot(options: CaptureOptions = {}): Promise<Uint8Array> {
    const { result, bytes } = await this.capture(options);
    if (options.emit !== false)
      this.emit({
        type: "image",
        data: result.data,
        mimeType: result.mimeType,
      });
    return bytes;
  }
  /**
   * One pixel's colour in the latest screenshot's pixel space (the [x, y] that click takes):
   * read from that screenshot when it is a PNG, else from a PNG captured at the same size.
   */
  async getPixel(x: number, y: number) {
    let image = this.lastImage;
    if (image?.mimeType !== "image/png" || this.requiresFreshScreenshot) {
      const { bytes } = await this.capture({
        ...(this.imageOptions ?? {}),
        format: "png",
      });
      image = { bytes, mimeType: "image/png" };
    }
    return pngPixel(image.bytes, x, y);
  }
  async getAXStateAndScreenshot(
    options: CaptureOptions = {},
  ): Promise<{ state: string; screenshot?: Uint8Array }> {
    try {
      const captured = await this.capture(options);
      const state = this.formatState(captured.state, options);
      if (options.emit !== false)
        this.emit({
          type: "image",
          data: captured.result.data,
          mimeType: captured.result.mimeType,
        });
      return { state, screenshot: captured.bytes };
    } catch (error) {
      if (String(error).includes("screen_recording_permission_required"))
        return { state: await this.getAXState(options) };
      throw error;
    }
  }
  async readText(options: ReadTextOptions = {}) {
    const {
      emit,
      disableDiffing: _,
      windowId,
      region,
      ...recognition
    } = options;
    let state: TextObservation;
    try {
      state = (await this.native("read_text", {
        ...recognition,
        app: this.identity,
        windowId,
        ...(this.imageOptions ? { image: this.imageOptions } : {}),
        ...(region
          ? {
              imageRegion: {
                x: region[0],
                y: region[1],
                width: region[2],
                height: region[3],
              },
            }
          : {}),
        includeObservation: true,
      })) as unknown as TextObservation;
    } catch (error) {
      this.requiresFreshScreenshot = this.imageSpace !== undefined;
      throw error;
    }
    const capture = state.ocr.capture;
    // Same pixel space as this app's screenshots, so coordinates never switch scale silently.
    const width = capture.imageWidth ?? capture.pixelWidth;
    const height = capture.imageHeight ?? capture.pixelHeight;
    const sx = width / capture.bounds.width;
    const sy = height / capture.bounds.height;
    this.observed = state;
    this.imageSpace = {
      windowId: capture.windowId,
      width,
      height,
      windowWidth: capture.bounds.width,
      windowHeight: capture.bounds.height,
      stateSignature: this.stateSignature(state),
      layoutSignature: this.layoutSignature(state),
    };
    this.requiresFreshScreenshot = false;
    this.inputSinceImage = false;
    const round = (value: number) => Math.round(value * 10) / 10;
    const pixels = (box: Box): [number, number, number, number] => [
      round((box.x - capture.bounds.x) * sx),
      round((box.y - capture.bounds.y) * sy),
      round(box.width * sx),
      round(box.height * sy),
    ];
    const points = new Map<string, Vec2>();
    const target = (id: string, box: Box) => {
      const [x, y, width, height] = pixels(box);
      const center: Vec2 = [round(x + width / 2), round(y + height / 2)];
      points.set(id, center);
      return { bounds: [x, y, width, height], center };
    };
    const lines = state.ocr.lines.map((line) => ({
      id: line.id,
      text: line.text,
      confidence: line.confidence,
      ...target(line.id, line.bounds),
      ...(line.words
        ? {
            words: line.words.map((word) => ({
              id: word.id,
              text: word.text,
              ...target(word.id, word.bounds),
            })),
          }
        : {}),
    }));
    const convert = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(convert);
      if (!value || typeof value !== "object") return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          key === "bounds" ? pixels(item as Box) : convert(item),
        ]),
      );
    };
    this.textSpace = { space: this.imageSpace, points };
    const result = {
      windowId: capture.windowId,
      coordinateSpace: "screenshot-pixels" as const,
      lines,
      truncated: state.ocr.truncated,
      blankCapture: state.ocr.blankCapture,
      ...(state.ocr.structure
        ? { structure: convert(state.ocr.structure) }
        : {}),
      timings: state.ocr.timings,
    };
    if (emit !== false) {
      const flags = `${result.truncated ? ", truncated" : ""}${result.blankCapture ? ", blank capture" : ""}`;
      const rows = lines.map(
        (line) =>
          `[${line.id}] (${line.bounds.join(",")}) ${line.confidence} ${JSON.stringify(line.text)}`,
      );
      this.emit({
        type: "text",
        text: `Text in ${state.app.name} window ${capture.windowId} (on-device OCR, ${state.ocr.level}, ${lines.length} lines${flags}; screenshot pixels):\n${rows.join("\n")}`,
      });
    }
    return result;
  }
  /** Set-of-marks capture: numbered image plus marks in its pixels (docs/features/marks.md). */
  async getMarks(
    options: CaptureOptions & {
      maxMarks?: number;
      minSize?: number;
      sources?: ("ax" | "text" | "shapes")[];
      annotate?: boolean;
      level?: "auto" | "fast" | "accurate";
    } = {},
  ) {
    const { emit, windowId, maxMarks, minSize, sources, annotate, level } =
      options;
    const requested = imageOptions(options);
    let state: Parameters<typeof cuaMarks>[0] & PairedObservation;
    try {
      state = (await this.native("observe_with_screenshot", {
        app: this.identity,
        windowId,
        marks: { maxMarks, minSize, sources, annotate, level },
        ...(requested ? { image: requested } : {}),
      })) as unknown as typeof state;
    } catch (error) {
      this.requiresFreshScreenshot = this.imageSpace !== undefined;
      throw error;
    }
    const capture = state.marks.capture;
    this.observed = state;
    this.imageOptions = requested;
    this.lastImage = undefined;
    this.imageSpace = {
      windowId: capture.windowId,
      width: capture.imageWidth,
      height: capture.imageHeight,
      windowWidth: capture.bounds.width,
      windowHeight: capture.bounds.height,
      stateSignature: this.stateSignature(state),
      layoutSignature: this.layoutSignature(state),
    };
    this.requiresFreshScreenshot = false;
    this.inputSinceImage = false;
    const { result, points, elements, text } = cuaMarks(state);
    this.textSpace = { space: this.imageSpace, points, elements };
    if (emit !== false) {
      const image = state.screenshot as
        | { data?: string; mimeType?: string }
        | undefined;
      if (typeof image?.data === "string" && image.mimeType)
        this.emit({
          type: "image",
          data: image.data,
          mimeType: image.mimeType,
        });
      this.emit({ type: "text", text });
    }
    return result;
  }
  /** A region of the last screenshot (in its pixels) at up to full density; never captures. */
  async zoom(
    region: [number, number, number, number],
    options: ImageOptions & { emit?: boolean } = {},
  ): Promise<Uint8Array> {
    if (
      !Array.isArray(region) ||
      region.length !== 4 ||
      !region.every(Number.isFinite)
    )
      throw new TypeError(
        "Expected [x, y, width, height] in screenshot pixels",
      );
    if (!this.imageSpace)
      throw new Error(
        "No screenshot to zoom into. Call getScreenshot() first.",
      );
    const requested = imageOptions(options);
    const result = await this.native("zoom", {
      windowId: this.imageSpace.windowId,
      imageRegion: {
        x: region[0],
        y: region[1],
        width: region[2],
        height: region[3],
      },
      imageSize: {
        width: this.imageSpace.width,
        height: this.imageSpace.height,
      },
      ...(requested ? { image: requested } : {}),
    });
    if (typeof result.data !== "string" || typeof result.mimeType !== "string")
      throw new Error("Zoom image unavailable");
    if (options.emit !== false) {
      this.emit({
        type: "image",
        data: result.data,
        mimeType: result.mimeType,
      });
      if (result.actedSince)
        this.emit({
          type: "text",
          text: "[Zoomed pixels predate the last action; take a new screenshot before relying on them.]",
        });
    }
    return new Uint8Array(Buffer.from(result.data, "base64"));
  }
  private textPoint(id: string): Vec2 {
    const point = this.textSpace?.points.get(id);
    if (!point)
      throw new Error(
        `Unknown text id ${id}. Call readText() and use an id from that result.`,
      );
    if (this.textSpace?.space !== this.imageSpace)
      throw new Error(
        "A newer screenshot replaced that text read. Call readText() again before clicking text.",
      );
    return point;
  }
  /** A text id or mark id: AX-backed marks click their element, others their centre. */
  private stringTarget(id: string): Record<string, unknown> {
    const element = this.textSpace?.elements?.get(id);
    if (element !== undefined && this.textSpace?.space === this.imageSpace)
      return { elementId: element };
    // Digits that name no text or mark: an element index ("195", as macos_observe gives it).
    if (/^\d+$/.test(id) && !this.textSpace?.points.has(id))
      return this.target(id);
    return this.target(this.textPoint(id));
  }
  private async action(
    operation: string,
    args: Record<string, unknown> = {},
  ): Promise<void> {
    await this.actionResult(operation, args);
  }
  private async actionResult(
    operation: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    // A failed capture leaves element and key actions alone: each reads fresh state first
    // (below). Only coordinates taken from the earlier image depend on it.
    if (
      this.requiresFreshScreenshot &&
      (args.relativePoint || args.relativeTo || args.relativePoints)
    )
      throw new Error(
        "The previous screenshot was invalidated (a later capture failed, or the window changed). Take a fresh screenshot with await app.getScreenshot() before coordinate input, or target an element index; key and element actions need no screenshot.",
      );
    const before = this.observed;
    const current = await this.observe(false);
    const converted = { ...args };
    if (args.relativePoint || args.relativeTo || args.relativePoints) {
      const window = this.imageSpace
        ? current.windows.find(
            (window) => window.windowId === this.imageSpace?.windowId,
          )
        : current.windows[0];
      if (!window)
        throw new Error(
          "Screenshot window is no longer available; take a fresh screenshot with await app.getScreenshot().",
        );
      if (
        this.imageSpace &&
        (Math.abs(window.bounds.Width - this.imageSpace.windowWidth) > 1 ||
          Math.abs(window.bounds.Height - this.imageSpace.windowHeight) > 1)
      )
        throw new Error(
          "Window resized; take a fresh screenshot with await app.getScreenshot() before coordinate input.",
        );
      if (
        this.imageSpace &&
        (this.inputSinceImage
          ? this.imageSpace.stateSignature !== this.stateSignature(current)
          : this.imageSpace.layoutSignature !== this.layoutSignature(current))
      )
        throw new Error(
          "The app state changed since the screenshot. Take a fresh screenshot with await app.getScreenshot() before coordinate input, or target an element index.",
        );
      const sx = this.imageSpace
        ? this.imageSpace.width / window.bounds.Width
        : 1;
      const sy = this.imageSpace
        ? this.imageSpace.height / window.bounds.Height
        : 1;
      const point = (value: unknown) => {
        const [x, y] = value as Vec2;
        if (!Number.isFinite(x) || !Number.isFinite(y))
          throw new TypeError("Finite coordinates are required");
        return [window.bounds.X + x / sx, window.bounds.Y + y / sy];
      };
      if (args.relativePoint) {
        const [x, y] = point(args.relativePoint);
        converted.x = x;
        converted.y = y;
        delete converted.relativePoint;
      }
      if (args.relativeTo) {
        const [x, y] = point(args.relativeTo);
        converted.to_x = x;
        converted.to_y = y;
        delete converted.relativeTo;
      }
      if (args.relativePoints) {
        converted.points = (args.relativePoints as unknown[]).map(point);
        delete converted.relativePoints;
      }
    }
    const checkedId = args.elementId ?? args.targetElementId;
    if (checkedId !== undefined && before && before !== current) {
      const old = before.elements.find(
        (item) => item.elementId === String(checkedId),
      );
      const fresh = current.elements.find(
        (item) => item.elementId === String(checkedId),
      );
      if (
        !old ||
        !fresh ||
        old.role !== fresh.role ||
        old.title !== fresh.title
      ) {
        // Apps that rebuild their accessibility nodes on every read (SwiftUI: System Settings) give
        // an unchanged control a new index between two reads; follow it only when exactly one
        // element is the same control (docs/features/tool-loop.md, section 11l).
        const same = old
          ? current.elements.filter((item) => sameControl(item, old))
          : [];
        if (same.length !== 1)
          throw new Error(
            "Element changed after the preceding action. Call getAXState and choose a fresh index.",
          );
        if (args.elementId !== undefined)
          converted.elementId = same[0].elementId;
        else converted.targetElementId = same[0].elementId;
      }
    }
    let result: Record<string, unknown>;
    try {
      result = await this.native("act", {
        ...converted,
        observationId: current.observationId,
        operation,
        delivery: this.delivery,
        // Each action observes first (above); the worker's next observation would go unused.
        successor: false,
      });
    } finally {
      this.inputSinceImage = true;
    }
    // A cell that fails later names what it already sent (src/repl-worker.ts); a cell that
    // succeeds drops this line.
    const on = converted.elementId ?? converted.targetElementId;
    this.emit({
      type: "text",
      kind: "action",
      text: `${operation.replace(/_/g, " ")}${on === undefined ? "" : ` on [${on}]`}`,
    });
    if (args.foreground === "lease" && result.lease) {
      this.lastLease = result.lease as LeaseReport;
      this.emit({
        type: "text",
        text: `Foreground lease: ${JSON.stringify({ restored: this.lastLease.restored, timings: this.lastLease.timings })}`,
      });
    }
    return result;
  }
  private target(value: number | string | Vec2): Record<string, unknown> {
    if (Array.isArray(value)) {
      if (value.length !== 2 || !value.every(Number.isFinite))
        throw new TypeError("Expected [x,y] with finite coordinates");
      return { relativePoint: value };
    }
    return { elementId: String(elementIndex(value)) };
  }
  private stateSignature(state: Observation): string {
    return JSON.stringify([state.app, state.elements, state.windows]);
  }
  /**
   * Where things are: the windows and each element's role and frame, not values, titles or focus
   * (docs/features/tool-loop.md, section 11ac). Until this app sends input, a screenshot's
   * coordinates need only this: activating the app, or a pane that keeps updating its text,
   * refused every click (round 2, Automator 2c38b942). After input, the whole state must match.
   */
  private layoutSignature(state: Observation): string {
    return JSON.stringify([
      state.app.pid,
      state.windows.map((window) => [window.windowId, window.bounds]),
      state.elements.map((element) => [element.role, element.bounds]),
    ]);
  }
  click(
    target: number | Vec2 | string | { focused: true },
    options: ClickOptions = {},
  ): Promise<void> {
    return this.action("click", {
      ...(typeof target === "object" && !Array.isArray(target)
        ? { target: "focused" }
        : typeof target === "string"
          ? this.stringTarget(target)
          : this.target(target)),
      button:
        aliases[options.mouseButton ?? ""] ?? options.mouseButton ?? "left",
      count: options.clickCount ?? 1,
      key: options.key,
      durationMs: options.durationMs,
      ...leaseArgs(options),
      ...summaryArg(options),
    });
  }
  drag(
    from: Vec2 | Vec2[],
    to?: Vec2 | ActionOptions,
    options: ActionOptions = {},
  ): Promise<void> {
    if (Array.isArray(from) && Array.isArray(from[0])) {
      const points = from as Vec2[];
      if (points.length < 2 || points.length > 20)
        throw new TypeError("drag(points) needs 2 to 20 [x,y] points");
      for (const point of points)
        if (point.length !== 2 || !point.every(Number.isFinite))
          throw new TypeError("Expected [x,y] points with finite coordinates");
      const pointOptions = (to as ActionOptions | undefined) ?? options;
      return this.action("drag", {
        relativePoints: points,
        ...leaseArgs(pointOptions),
        ...summaryArg(pointOptions),
      });
    }
    return this.action("drag", {
      ...this.target(from as Vec2),
      relativeTo: to,
      ...leaseArgs(options),
      ...summaryArg(options),
    });
  }
  /** Hover: per-process mouse moves only; returns the windows that appeared (tool tips). */
  async hover(
    target: number | Vec2,
    options: ActionOptions & { durationMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.actionResult("move", {
      ...this.target(target),
      durationMs: options.durationMs,
      ...leaseArgs(options),
      ...summaryArg(options),
    });
    return result.hover as Record<string, unknown>;
  }
  /** Opens a context menu in the background, lists it, chooses path or closes it. */
  async contextMenu(
    target: number | Vec2,
    options: SummaryOption & { path?: string | string[]; method?: string } = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.actionResult("context_menu", {
      ...this.target(target),
      menuMethod: options.method,
      path: options.path === undefined ? undefined : menuPath(options.path),
      ...summaryArg(options),
    });
    return result.contextMenu as Record<string, unknown>;
  }
  /** Quits the app through its own Quit command; force discards unsaved work. */
  quit(
    options: SummaryOption & { force?: boolean; timeoutMs?: number } = {},
  ): Promise<Record<string, unknown>> {
    return this.native("quit_app", {
      app: this.identity,
      force: options.force,
      timeoutMs: options.timeoutMs,
      protectedPids: ancestorPids(),
      ...summaryArg(options),
    });
  }
  scroll(
    target: number | Vec2,
    direction: string,
    pages = 1,
    options: ActionOptions = {},
  ): Promise<void> {
    if (typeof pages !== "number" || !Number.isFinite(pages) || pages <= 0)
      throw new TypeError(
        "macOS scroll accepts a positive page count, not pixels",
      );
    const normalized = aliases[direction] ?? direction;
    if (!["up", "down", "left", "right"].includes(normalized))
      throw new TypeError("Invalid scroll direction");
    const item =
      typeof target === "number"
        ? this.observed?.elements.find(
            (item) => item.elementId === String(target),
          )
        : undefined;
    const dimension = ["up", "down"].includes(normalized)
      ? item?.bounds?.height
      : item?.bounds?.width;
    return this.action("scroll", {
      ...this.target(target),
      direction: normalized,
      amount: Math.max(1, Math.round((dimension ?? 500) * pages)),
      ...leaseArgs(options),
      ...summaryArg(options),
    });
  }
  selectText(
    index: number,
    text: string,
    options: SummaryOption & {
      prefix?: string;
      suffix?: string;
      selectionType?: "text" | "cursor_before" | "cursor_after";
    } = {},
  ): Promise<void> {
    return this.action("select_text", {
      ...this.target(index),
      text,
      prefix: options.prefix,
      suffix: options.suffix,
      selection: options.selectionType ?? "text",
      ...summaryArg(options),
    });
  }
  setValue(
    index: number,
    value: string | number,
    options: SummaryOption = {},
  ): Promise<void> {
    return this.action("set_value", {
      ...this.target(index),
      // A slider takes a number (round 3, 2c70d1c2 passed 0.5); the worker reads it from text.
      text: String(value),
      ...summaryArg(options),
    });
  }
  performSecondaryAction(
    index: number,
    action: string,
    options: SummaryOption = {},
  ): Promise<void> {
    return this.action("secondary_action", {
      ...this.target(index),
      action,
      ...summaryArg(options),
    });
  }
  async typeText(
    text: string,
    options: ActionOptions & TypeTextOptions = {},
  ): Promise<Record<string, unknown> | undefined> {
    const { foreground, leaseIdleMs, leaseTimeoutMs, summary, ...typing } =
      options;
    const result = await this.actionResult("type_text", {
      text,
      ...typing,
      ...leaseArgs({ foreground, leaseIdleMs, leaseTimeoutMs }),
      ...summaryArg({ summary }),
    });
    const { typing: route, replaced, substitutions, focusedTarget } = result;
    return route || replaced || substitutions || focusedTarget
      ? { typing: route, replaced, substitutions, focusedTarget }
      : undefined;
  }
  pressKey(
    key: string,
    options: ActionOptions & { durationMs?: number; target?: "focused" } = {},
  ): Promise<void> {
    return this.action("press_key", {
      key,
      durationMs: options.durationMs,
      target: options.target,
      ...leaseArgs(options),
      ...summaryArg(options),
    });
  }
  paste(
    text: string,
    options: ActionOptions & { format?: "text" | "md" | "html" } = {},
  ): Promise<void> {
    return this.action("paste", {
      text,
      format: options.format ?? "text",
      ...leaseArgs(options),
      ...summaryArg(options),
    });
  }
  /**
   * The report of the latest foreground lease. A method, not only the `lastLease` property: in the
   * js tool the app is a service handle, which passes method results but not later property values.
   */
  getLastLease(): LeaseReport | undefined {
    return this.lastLease;
  }
  /** Session video of one of this app's windows; see macos_record. */
  record(
    action: "start" | "stop" | "status",
    options: RecordOptions & SummaryOption = {},
  ): Promise<Record<string, unknown>> {
    const { summary, ...rest } = options;
    return this.native("record", {
      ...recordArgs(action, this.identity, rest),
      ...summaryArg({ summary }),
    });
  }
  /** Accessibility scrolling (no wheel events); returns positions before and after. */
  scrollIntoView(
    index: number,
    options: SummaryOption & {
      strategy?: (typeof scrollStrategies)[number];
    } = {},
  ): Promise<Record<string, unknown>> {
    return this.preciseScroll(index, { mode: "reveal", ...options });
  }
  scrollTo(
    index: number,
    position: SummaryOption & { vertical?: number; horizontal?: number },
  ): Promise<Record<string, unknown>> {
    return this.preciseScroll(index, { mode: "position", ...position });
  }
  scrollPage(
    index: number,
    direction: string,
    pages = 1,
    options: SummaryOption = {},
  ): Promise<Record<string, unknown>> {
    return this.preciseScroll(index, {
      mode: "page",
      direction: aliases[direction] ?? direction,
      pages,
      ...summaryArg(options),
    });
  }
  private async preciseScroll(
    index: number,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await this.actionResult("scroll_to", {
      ...args,
      targetElementId: String(elementIndex(index)),
    });
    return result.scroll as Record<string, unknown>;
  }
  async getMenu(
    options: { menu?: string; depth?: number; emit?: boolean } = {},
  ): Promise<string> {
    const result = await this.native("menu", {
      app: this.identity,
      menu: options.menu,
      depth: options.depth,
    });
    const text = formatMenu(result);
    if (options.emit !== false) this.emit({ type: "text", text });
    return text;
  }
  async invokeMenu(
    path: string | string[],
    options: SummaryOption = {},
  ): Promise<Record<string, unknown>> {
    const result = await this.actionResult("menu_invoke", {
      path: menuPath(path),
      ...summaryArg(options),
    });
    return result.menu as Record<string, unknown>;
  }
  /** Read-only report of modal UI blocking this app (see docs/features/blockers.md). */
  async getBlockers(options: { emit?: boolean } = {}) {
    const report = (await this.native("blockers", {
      app: this.identity,
    })) as unknown as BlockerReport;
    if (options.emit !== false)
      this.emit({ type: "text", text: formatBlockers(report) });
    return report.blockers;
  }
  async activate(options: SummaryOption = {}): Promise<void> {
    await this.native("activate_app", {
      app: this.identity,
      ...summaryArg(options),
    });
    this.delivery = "foreground";
  }
  background(): void {
    this.delivery = "background";
  }
  /** Event-driven wait on this app; a match refreshes the state used by the next action. */
  async waitFor(
    conditions: WaitCondition | WaitCondition[],
    options: WaitOptions = {},
  ) {
    const { observation, ...result } = await runWait(
      this.native,
      this.identity,
      conditions,
      options,
    );
    if (options.emit !== false)
      this.emit({ type: "text", text: describeWait({ ...result }) });
    if (observation) {
      this.observed = observation as unknown as Observation;
      this.formatState(this.observed, { emit: options.emit });
    }
    return {
      ...result,
      observationId: (observation as Observation | null | undefined)
        ?.observationId,
    };
  }
  private async window(
    operation: WindowOperation,
    args: Record<string, unknown> = {},
    target: WindowTarget & SummaryOption = {},
  ): Promise<Record<string, unknown>> {
    const request = {
      ...windowRequest(this.identity, operation, args, target),
      ...summaryArg(target),
    };
    try {
      return await this.native("window", request);
    } finally {
      // Moving or resizing changes screenshot geometry even when the call failed midway.
      if (operation !== "get")
        this.requiresFreshScreenshot = this.imageSpace !== undefined;
    }
  }
  async getWindows(options: Options = {}) {
    const result = await this.native("window", {
      app: this.identity,
      operation: "get",
    });
    if (options.emit !== false)
      this.emit({ type: "text", text: JSON.stringify(result.windows) });
    return result.windows as Record<string, unknown>[];
  }
  setWindowFrame(
    frame: { x?: number; y?: number; width?: number; height?: number },
    target: WindowTarget & SummaryOption = {},
  ) {
    return this.window("set_frame", frame, target);
  }
  moveWindowToAgentDisplay(target: WindowTarget & SummaryOption = {}) {
    return this.window("move_to_agent_display", {}, target);
  }
  moveWindowToDisplay(
    displayId: number,
    target: WindowTarget & SummaryOption = {},
  ) {
    return this.window("move_to_display", { displayId }, target);
  }
  minimizeWindow(target: WindowTarget & SummaryOption = {}) {
    return this.window("minimize", {}, target);
  }
  unminimizeWindow(target: WindowTarget & SummaryOption = {}) {
    return this.window("unminimize", {}, target);
  }
  enterFullScreen(target: WindowTarget & { allowSpaceSwitch?: boolean } = {}) {
    return this.window(
      "enter_full_screen",
      { allowSpaceSwitch: target.allowSpaceSwitch },
      target,
    );
  }
  exitFullScreen(target: WindowTarget & { allowSpaceSwitch?: boolean } = {}) {
    return this.window(
      "exit_full_screen",
      { allowSpaceSwitch: target.allowSpaceSwitch },
      target,
    );
  }
  raiseWindow(target: WindowTarget & SummaryOption = {}) {
    return this.window("raise", {}, target);
  }
  closeWindow(target: WindowTarget & SummaryOption = {}) {
    return this.window("close", {}, target);
  }
}

/** What this Mac supports (native/Capabilities.swift), without per-entry detail. */
async function capabilitySummary(native: NativeCall) {
  const report = await native("capabilities");
  return {
    os: (report.os as { version?: string } | undefined)?.version,
    arch: report.arch,
    translated: report.translated,
    available: report.available,
    unavailable: report.unavailable,
  };
}

export function createCua(native: NativeCall, emit: Emit, scope?: CellScope) {
  const browser = new BrowserAPI(
    emit,
    (input) => native("browser_activity", input),
    scope,
  );
  const apps = new Map<string, NativeApp>();
  let documented = false;
  const docs = () => {
    if (!documented) {
      emit({ type: "text", text: documentation });
      documented = true;
    }
  };
  async function listApps(
    options: Options & { includeBackground?: boolean } = {},
  ) {
    const result = await native(
      "list_apps",
      options.includeBackground ? { includeBackground: true } : {},
    );
    const apps = (
      result.apps as {
        bundleId: string;
        name: string;
        isRunning: boolean;
        pid: number;
        kind?: string;
      }[]
    ).map((item) => ({
      id: item.bundleId || String(item.pid),
      displayName: item.name,
      isRunning: item.isRunning,
      ...(item.kind ? { kind: item.kind } : {}),
    }));
    if (options.emit !== false)
      emit({ type: "text", text: JSON.stringify(apps) });
    return apps;
  }
  return {
    computer: {
      target: "mac",
      launch_app: async (input: { app: string }) => {
        await native("start_app", input);
      },
    },
    async getState(options: Options = {}) {
      docs();
      const errors: string[] = [];
      const [appResult, browserResult, capabilityResult] =
        await Promise.allSettled([
          listApps({ emit: false }),
          (async () =>
            await Promise.all(
              (await browser.listBrowsers({ emit: false })).map(
                async (item) => ({
                  ...item,
                  tabs: await browser.listTabs({
                    browser: item.id,
                    emit: false,
                  }),
                }),
              ),
            ))(),
          capabilitySummary(native),
        ]);
      if (appResult.status === "rejected")
        errors.push(`Apps: ${appResult.reason}`);
      if (browserResult.status === "rejected")
        errors.push(`Browsers: ${browserResult.reason}`);
      if (capabilityResult.status === "rejected")
        errors.push(`Capabilities: ${capabilityResult.reason}`);
      const state = {
        apps: appResult.status === "fulfilled" ? appResult.value : [],
        browsers:
          browserResult.status === "fulfilled" ? browserResult.value : [],
        ...(capabilityResult.status === "fulfilled"
          ? { capabilities: capabilityResult.value }
          : {}),
        ...(errors.length ? { errors } : {}),
      };
      if (options.emit !== false)
        emit({ type: "text", text: JSON.stringify(state) });
      return state;
    },
    async initialize() {
      return this.getState();
    },
    /** This session's own recent activity timeline entries (metadata only). */
    async getActivity(options: { limit?: number; emit?: boolean } = {}) {
      const result = await native("activity", {
        operation: "list",
        limit: options.limit ?? 50,
      });
      if (options.emit !== false)
        emit({ type: "text", text: JSON.stringify(result.entries) });
      return result.entries as Record<string, unknown>[];
    },
    /** Keep the display on for the current task, only when the user's menu policy allows it. */
    keepDisplayAwake(on = true) {
      return native("keep_awake", { display: on });
    },
    async rewriteDocumentation() {
      emit({ type: "text", text: documentation });
    },
    listApps,
    getLayout: (options: { emit?: boolean; limit?: number } = {}) =>
      getLayout(native, emit, options),
    systemUI: createSystemUI(native, emit),
    workflows: createWorkflows(native, emit),
    teach: createTeach(native, emit),
    ...createStructuredActions(native, emit),
    async waitFor(
      conditions: WaitCondition | WaitCondition[],
      options: WaitOptions & { app?: string } = {},
    ) {
      const { app, ...rest } = options;
      const result = await runWait(native, app, conditions, rest);
      if (options.emit !== false)
        emit({ type: "text", text: describeWait(result) });
      return result;
    },
    async getApp(identity: string) {
      if (typeof identity !== "string")
        throw new TypeError(
          "On macOS getApp accepts an app name, path, or bundle ID",
        );
      docs();
      let binding = apps.get(identity);
      if (!binding) {
        binding = new NativeApp(identity, native, emit);
        apps.set(identity, binding);
      }
      try {
        await binding.getAXState({ disableDiffing: true });
      } catch (error) {
        if (!String(error).includes("app_not_running")) throw error;
        await native("start_app", { app: identity });
        await binding.getAXState({ disableDiffing: true });
      }
      return binding;
    },
    browsers: {
      list: () => browser.listBrowsers({ emit: false }),
      get: (id: string) => browser.getBrowser({ id }),
      getDefault: () => browser.getBrowser(),
      getForUrl: (url: string) => browser.getBrowser({ url }),
    },
    listBrowsers: browser.listBrowsers.bind(browser),
    listTabs: browser.listTabs.bind(browser),
    getBrowser: browser.getBrowser.bind(browser),
    getTab: browser.getTab.bind(browser),
    createBrowserTab: browser.createBrowserTab.bind(browser),
  };
}
