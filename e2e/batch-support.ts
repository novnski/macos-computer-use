import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
export type Json = any;
export type Result = {
  ok: boolean;
  data: Json;
  error?: { code: string; message: string; details?: Json };
  images: { data: string; mimeType: string }[];
  ms: number;
  /** Whether the result carried structuredContent; macos_batch answers in content only. */
  structured: boolean;
  /** The text items, joined (macos_screenshot's metadata is its text item). */
  text?: string;
  /** Original MCP content order; image ordinals alone are not content indexes. */
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
};
export type CaseRecord = {
  name: string;
  status: "passed" | "failed" | "blocked" | "skipped";
  ms: number;
  details?: Record<string, unknown>;
  error?: string;
};
export const bundleId = "dev.novnski.macos-computer-use.fixture.batch";
export const ok = (result: Result, label: string) => {
  const data = result.data;
  const steps = Array.isArray(data?.steps)
    ? data.steps.map((step: Json) => ({
        index: step.index,
        type: step.type,
        status: step.status,
        dispatched: step.dispatched,
        elapsedMs: step.elapsedMs,
        error: step.error,
      }))
    : undefined;
  assert.equal(
    result.ok,
    true,
    `${label}: ${JSON.stringify({ error: result.error, status: data?.status, stoppedAt: data?.stoppedAt, steps }).slice(0, 5000)}`,
  );
};
export type FixtureState = {
  pid: number;
  active: boolean;
  count: number;
  name: string;
  slider: number;
  canvasDots: number;
  panelOpen: boolean;
  targetPresent: boolean;
  stepSlider: number;
  dialogOpen: boolean;
  events: { name: string; at: number; [key: string]: unknown }[];
};
export async function eventually<T>(
  read: () => Promise<T>,
  test: (value: T) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let last: T = await read();
  while (Date.now() < end) {
    if (test(last)) return last;
    await Bun.sleep(25);
    last = await read();
  }
  throw new Error(`${label}: ${JSON.stringify(last).slice(0, 800)}`);
}
export const events = (value: FixtureState, name: string, after = 0) =>
  value.events.filter((item) => item.name === name && item.at >= after);
export function element(observation: Json, role: string, title?: string): Json {
  const found = observation.elements.find(
    (item: Json) =>
      item.role === role &&
      (title === undefined ||
        item.title === title ||
        item.value === title ||
        item.description === title),
  );
  assert.ok(found, `no ${role} ${title ?? ""} in the observation`);
  return found;
}
export const center = (item: Json) => ({
  x: item.bounds.x + item.bounds.width / 2,
  y: item.bounds.y + item.bounds.height / 2,
});
export const cancelWaitMs = 1500;
export const nextStepMs = 1000;
export const countLabel = (observation: Json) =>
  observation.elements.find(
    (item: Json) =>
      item.role === "AXStaticText" && String(item.value).startsWith("Count:"),
  );
export function decodePng(bytes: Buffer) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 4;
  const idat: Buffer[] = [];
  while (offset < bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.equal(data[8], 8, "8-bit PNG");
      channels = data[9] === 6 ? 4 : data[9] === 2 ? 3 : 0;
      assert.ok(channels, `PNG color type ${data[9]}`);
      assert.equal(data[12], 0, "non-interlaced PNG");
    }
    if (type === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const corner =
        y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - corner);
        predicted = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      pixels[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}
export function magentaBox(png: ReturnType<typeof decodePng>) {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < png.height; y++)
    for (let x = 0; x < png.width; x++) {
      const at = (y * png.width + x) * png.channels;
      const [r, g, b] = [
        png.pixels[at],
        png.pixels[at + 1],
        png.pixels[at + 2],
      ];
      // Magenta in any display color space; anti-aliased edges are excluded.
      if (r > 200 && g < 100 && b > 200) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
    }
  assert.ok(maxX >= 0, "magenta target not found in the capture");
  return { minX, minY, maxX, maxY };
}
