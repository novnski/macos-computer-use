export const domain = "dev.novnski.macos-computer-use.worker.e2e";
export const fixturePrefix = "dev.novnski.macos-computer-use.fixture";
export type Json = any;
export type Check = {
  name: string;
  ok: boolean;
  details?: unknown;
  at: string;
};
export const sleep = (ms: number) =>
  new Promise((done) => setTimeout(done, ms));
export type Box = { x: number; y: number; width: number; height: number };
export const inset = (box: Box, by: number): Box => ({
  x: box.x + by,
  y: box.y + by,
  width: Math.max(1, box.width - 2 * by),
  height: Math.max(1, box.height - 2 * by),
});
export const intersect = (a: Box, b: Box): Box | undefined => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y
    ? { x, y, width: right - x, height: bottom - y }
    : undefined;
};
export const near = (a: number, b: number, tolerance: number) =>
  Math.abs(a - b) <= tolerance;
export type Role = keyof typeof roles;
export type Result = {
  ok: boolean;
  data: Json;
  error?: { code: string; message: string; details?: Json };
  texts: string[];
  images: { data: string; mimeType: string }[];
  links: Json[];
  meta: Json;
  ms: number;
};
export type Measure = {
  pixels: number;
  mean: number[];
  min: number[];
  max: number[];
  counts: Record<string, number>;
  name?: string;
};
export const fraction = (measure: Measure | undefined, name: string) =>
  measure && measure.pixels > 0
    ? (measure.counts[name] ?? 0) / measure.pixels
    : 0;
export const toPixels = (
  box: Box,
  origin: { x: number; y: number },
  perPoint: number,
): Box => ({
  x: (box.x - origin.x) * perPoint,
  y: (box.y - origin.y) * perPoint,
  width: box.width * perPoint,
  height: box.height * perPoint,
});

import type { roles } from "./capture-privacy.js";
