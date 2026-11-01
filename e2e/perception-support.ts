import assert from "node:assert/strict";
export const app = "dev.novnski.macos-computer-use.fixture";
export type Box = { x: number; y: number; width: number; height: number };
export type Element = {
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
};
export type Observation = {
  observationId: string;
  elements: Element[];
  windows: {
    windowId: number;
    bounds: { X: number; Y: number; Width: number; Height: number };
  }[];
  truncated: boolean;
};
export type ImageMeta = {
  mimeType: string;
  windowId: number;
  pixelWidth: number;
  pixelHeight: number;
  sourcePixelWidth: number;
  sourcePixelHeight: number;
  pixelsPerPoint: number;
  bounds: Box;
  capturedAt: string;
  captureId: string;
};
export type ZoomMeta = {
  mimeType: string;
  windowId: number;
  captureId: string;
  pixelWidth: number;
  pixelHeight: number;
  pixelsPerPoint: number;
  region: Box;
  imageRegion: Box;
  sourceRegion: Box;
  capturedAt: string;
  ageMs: number;
  actedSince: boolean;
};
export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };
export type Structured = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: { code: string; message: string };
};
export type Reply = {
  content: Content[];
  structured?: Structured;
  isError: boolean;
  ms: number;
};
export type Row = {
  build: "before" | "after" | "after-off" | "after-codex" | "after-gateway";
  step: string;
  tool: string;
  args: Record<string, unknown>;
  ms: number;
  runs: number[];
  contentTextBytes: number;
  structuredBytes: number;
  imageBytes: number;
  imageBase64Bytes: number;
  imageMime?: string;
  width?: number;
  height?: number;
  pixels: number;
  estimatedTokens: number;
  /** Estimated tokens each client hands its model (docs/features/perception-budget.md). */
  forwarded: { claudeCode: number; codex: number; wholeResult: number };
};
export async function until<T>(
  read: () => Promise<T>,
  matches: (value: T) => boolean,
  label: string,
) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (matches(value)) return value;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await Bun.sleep(40);
  }
}
export const centre = (box: Box) => [
  box.x + box.width / 2,
  box.y + box.height / 2,
];
export type Session = Awaited<ReturnType<typeof connect>>;
export const textOf = (reply: Reply) =>
  reply.content.find((item) => item.type === "text")?.text ?? "";
export const jsOutput = (reply: Reply) =>
  reply.content.filter((item) => item.type === "text").at(-1)?.text ?? "";
export function imageOf(reply: Reply) {
  const image = reply.content.find((item) => item.type === "image");
  assert.ok(image?.type === "image", "reply has an image");
  return { bytes: Buffer.from(image.data, "base64"), image };
}
export function metaOf<T>(reply: Reply): T {
  const parsed: unknown = JSON.parse(textOf(reply));
  assert.ok(
    parsed && typeof parsed === "object" && !Array.isArray(parsed),
    "image metadata must be an object",
  );
  if ("ok" in parsed) {
    const envelope = parsed as { ok: unknown; data?: unknown };
    assert.equal(
      envelope.ok,
      true,
      "image metadata envelope must report success",
    );
    assert.ok(
      envelope.data &&
        typeof envelope.data === "object" &&
        !Array.isArray(envelope.data),
      "successful image metadata must contain data",
    );
    return envelope.data as T;
  }
  return parsed as T;
}
export function forwarded(
  reply: Reply,
  textBytes: number,
  pixels: number,
  base64Bytes: number,
) {
  const image = Math.ceil(pixels / 750);
  const structured = reply.structured
    ? Buffer.byteLength(JSON.stringify(reply.structured))
    : 0;
  const claudeCode = Math.ceil(textBytes / 4) + image;
  return {
    claudeCode,
    codex: reply.structured ? Math.ceil(structured / 4) : claudeCode,
    wholeResult: Math.ceil((textBytes + structured + base64Bytes) / 4),
  };
}
export const clientCell = (row?: Row) =>
  row
    ? `${row.forwarded.claudeCode} / ${row.forwarded.codex} / ${row.forwarded.wholeResult}`
    : "n/a";
export const tokens = (row: Row | undefined, client: keyof Row["forwarded"]) =>
  row ? String(row.forwarded[client]) : "n/a";
export const cell = (row?: Row) =>
  row
    ? `${row.contentTextBytes + row.imageBytes} B, ${row.pixels ? `${row.width}×${row.height} px, ` : ""}~${row.estimatedTokens} tok, ${row.ms} ms`
    : "n/a";

import type { connect } from "./perception.js";
