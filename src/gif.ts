import { inflateSync } from "node:zlib";

/** RGBA pixels, row-major. */
export type Image = { width: number; height: number; data: Uint8Array };

/** Decodes the 8-bit PNGs Chrome produces (gray, RGB, palette, gray+alpha, RGBA; no interlace). */
export function decodePng(bytes: Uint8Array): Image {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.readUInt32BE(0) !== 0x89504e47) throw new Error("Not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const chunks: Buffer[] = [];
  while (offset + 8 <= view.length) {
    const length = view.readUInt32BE(offset);
    const kind = view.toString("latin1", offset + 4, offset + 8);
    const data = view.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (kind === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      type = data[9];
      interlace = data[12];
    } else if (kind === "PLTE") palette = data;
    else if (kind === "tRNS") transparency = data;
    else if (kind === "IDAT") chunks.push(data);
    else if (kind === "IEND") break;
  }
  if (depth !== 8 || interlace !== 0 || !width || !height)
    throw new Error(`Unsupported PNG (depth ${depth}, interlace ${interlace})`);
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[
    type
  ];
  if (!channels) throw new Error(`Unsupported PNG color type ${type}`);
  const raw = inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = y * (stride + 1) + 1;
    const out = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[line + x];
      const left = x >= channels ? pixels[out + x - channels] : 0;
      const up = y > 0 ? pixels[out - stride + x] : 0;
      const corner =
        y > 0 && x >= channels ? pixels[out - stride + x - channels] : 0;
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
      pixels[out + x] = (value + predicted) & 0xff;
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += channels) {
    let r: number;
    let g: number;
    let b: number;
    let a = 255;
    if (type === 0 || type === 4) {
      r = g = b = pixels[j];
      if (type === 4) a = pixels[j + 1];
    } else if (type === 3) {
      const index = pixels[j];
      r = palette?.[index * 3] ?? 0;
      g = palette?.[index * 3 + 1] ?? 0;
      b = palette?.[index * 3 + 2] ?? 0;
      a = transparency?.[index] ?? 255;
    } else {
      r = pixels[j];
      g = pixels[j + 1];
      b = pixels[j + 2];
      if (type === 6) a = pixels[j + 3];
    }
    // Flatten onto white: a GIF frame has no partial transparency.
    data[i * 4] = (r * a + 255 * (255 - a)) / 255;
    data[i * 4 + 1] = (g * a + 255 * (255 - a)) / 255;
    data[i * 4 + 2] = (b * a + 255 * (255 - a)) / 255;
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

/** Nearest-neighbour resize (frames are only resized when the viewport changed mid-recording). */
export function resize(image: Image, width: number, height: number): Image {
  if (image.width === width && image.height === height) return image;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(
      image.height - 1,
      Math.floor((y * image.height) / height),
    );
    for (let x = 0; x < width; x++) {
      const sx = Math.min(
        image.width - 1,
        Math.floor((x * image.width) / width),
      );
      const from = (sy * image.width + sx) * 4;
      const to = (y * width + x) * 4;
      data[to] = image.data[from];
      data[to + 1] = image.data[from + 1];
      data[to + 2] = image.data[from + 2];
      data[to + 3] = 255;
    }
  }
  return { width, height, data };
}

export type Color = [number, number, number];
export const overlayColors = {
  click: [255, 59, 48] as Color,
  labelBackground: [24, 24, 27] as Color,
  labelText: [255, 255, 255] as Color,
  progressTrack: [60, 60, 67] as Color,
  progress: [37, 99, 235] as Color,
};

function blend(image: Image, x: number, y: number, color: Color, alpha = 1) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
  const i = (Math.floor(y) * image.width + Math.floor(x)) * 4;
  const d = image.data;
  d[i] = d[i] + (color[0] - d[i]) * alpha;
  d[i + 1] = d[i + 1] + (color[1] - d[i + 1]) * alpha;
  d[i + 2] = d[i + 2] + (color[2] - d[i + 2]) * alpha;
}

export function fillRect(
  image: Image,
  x: number,
  y: number,
  width: number,
  height: number,
  color: Color,
  alpha = 1,
) {
  for (
    let yy = Math.max(0, Math.floor(y));
    yy < Math.min(image.height, y + height);
    yy++
  )
    for (
      let xx = Math.max(0, Math.floor(x));
      xx < Math.min(image.width, x + width);
      xx++
    )
      blend(image, xx, yy, color, alpha);
}

/** A ring centred on (cx, cy) with a soft edge. */
export function ring(
  image: Image,
  cx: number,
  cy: number,
  radius: number,
  thickness: number,
  color: Color,
) {
  const outer = radius + thickness / 2 + 1;
  for (let y = Math.floor(cy - outer); y <= cy + outer; y++)
    for (let x = Math.floor(cx - outer); x <= cx + outer; x++) {
      const distance = Math.abs(
        Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius,
      );
      const alpha = Math.max(0, Math.min(1, thickness / 2 + 0.5 - distance));
      if (alpha > 0) blend(image, x, y, color, alpha);
    }
}

export function line(
  image: Image,
  from: [number, number],
  to: [number, number],
  thickness: number,
  color: Color,
) {
  const steps = Math.max(
    1,
    Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1])),
  );
  const half = thickness / 2;
  for (let s = 0; s <= steps; s++) {
    const x = from[0] + ((to[0] - from[0]) * s) / steps;
    const y = from[1] + ((to[1] - from[1]) * s) / steps;
    fillRect(image, x - half, y - half, thickness, thickness, color);
  }
}

export function arrow(
  image: Image,
  from: [number, number],
  to: [number, number],
  color: Color,
) {
  line(image, from, to, 3, color);
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  for (const side of [-1, 1]) {
    const a = angle + Math.PI - (side * Math.PI) / 7;
    line(
      image,
      to,
      [to[0] + Math.cos(a) * 14, to[1] + Math.sin(a) * 14],
      3,
      color,
    );
  }
}

// A hand-drawn 5x7 font for labels (upper case; lower case is drawn as upper case).
const glyphs: Record<string, string> = {
  A: ".###.#...##...#######...##...##...#",
  B: "####.#...##...#####.#...##...#####.",
  C: ".###.#...##....#....#....#...#.###.",
  D: "####.#...##...##...##...##...#####.",
  E: "######....#....####.#....#....#####",
  F: "######....#....####.#....#....#....",
  G: ".###.#...##....#.####...##...#.####",
  H: "#...##...##...#######...##...##...#",
  I: ".###...#....#....#....#....#...###.",
  J: "..###...#....#....#....#.#..#..##..",
  K: "#...##..#.#.#..##...#.#..#..#.#...#",
  L: "#....#....#....#....#....#....#####",
  M: "#...###.###.#.##.#.##...##...##...#",
  N: "#...##...###..##.#.##..###...##...#",
  O: ".###.#...##...##...##...##...#.###.",
  P: "####.#...##...#####.#....#....#....",
  Q: ".###.#...##...##...##.#.##..#..##.#",
  R: "####.#...##...#####.#.#..#..#.#...#",
  S: ".#####....#.....###.....#....#####.",
  T: "#####..#....#....#....#....#....#..",
  U: "#...##...##...##...##...##...#.###.",
  V: "#...##...##...##...##...#.#.#...#..",
  W: "#...##...##...##.#.##.#.##.#.#.#.#.",
  X: "#...##...#.#.#...#...#.#.#...##...#",
  Y: "#...##...#.#.#...#....#....#....#..",
  Z: "#####....#...#...#...#...#....#####",
  "0": ".###.#...##..###.#.###..##...#.###.",
  "1": "..#...##....#....#....#....#...###.",
  "2": ".###.#...#....#...#...#...#...#####",
  "3": "####.....#....#.###.....#....#####.",
  "4": "...#...##..#.#.#..#.#####...#....#.",
  "5": "######....####.....#....##...#.###.",
  "6": "..##..#...#....####.#...##...#.###.",
  "7": "#####....#...#...#...#....#....#...",
  "8": ".###.#...##...#.###.#...##...#.###.",
  "9": ".###.#...##...#.####....#...#..##..",
  " ": "...................................",
  ".": "..........................##...##..",
  ",": "....................##....#...#....",
  ":": ".....##...##.........##...##.......",
  ";": ".....##...##.........##....#...#...",
  "!": "..#....#....#....#....#.........#..",
  "?": ".###.#...#....#...#...#.........#..",
  '"': ".#.#..#.#..........................",
  "'": "..#....#...........................",
  "-": "...............#####...............",
  _: "..............................#####",
  "/": "....#...#....#...#...#....#...#....",
  "(": "...#...#...#....#....#.....#.....#.",
  ")": ".#.....#.....#....#....#...#...#...",
  "[": ".###..#....#....#....#....#....###.",
  "]": ".###....#....#....#....#....#..###.",
  "@": ".###.#...##.####.#.##.####.....###.",
  "#": ".#.#..#.#.#####.#.#.#####.#.#..#.#.",
  "&": ".##..#..#.#.#...#...#.#.##..#..##.#",
  "+": ".......#....#..#####..#....#.......",
  "=": "..........#####.....#####..........",
  "*": ".....#.#.#.###.#####.###.#.#.#.....",
  "<": "...#...#...#...#.....#.....#.....#.",
  ">": ".#.....#.....#.....#...#...#...#...",
  "%": "##..###..#...#...#...#...#..###..##",
  $: "..#...#####.#...###...#.#####...#..",
  "…": ".........................#.#.##.#.#",
  "→": ".......#.....#.#####...#...#.......",
  "↑": "..#...###.#.#.#..#....#....#....#..",
  "↓": "..#....#....#....#..#.#.#.###...#..",
};

/** Draws text with the label font; returns the drawn width. */
export function text(
  image: Image,
  value: string,
  x: number,
  y: number,
  scale: number,
  color: Color,
) {
  let cursor = x;
  for (const character of value.toUpperCase()) {
    const glyph = glyphs[character] ?? glyphs["?"];
    for (let row = 0; row < 7; row++)
      for (let column = 0; column < 5; column++)
        if (glyph[row * 5 + column] === "#")
          fillRect(
            image,
            cursor + column * scale,
            y + row * scale,
            scale,
            scale,
            color,
          );
    cursor += 6 * scale;
  }
  return cursor - x;
}
export const textWidth = (value: string, scale: number) =>
  [...value].length * 6 * scale;

/** Popularity palette over 15-bit colors, with the overlay colors always present. */
function palette(image: Image, rect: Rect, reserved: Color[], size: number) {
  const counts = new Uint32Array(32768);
  for (let y = rect.y; y < rect.y + rect.height; y++)
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      const i = (y * image.width + x) * 4;
      counts[
        ((image.data[i] >> 3) << 10) |
          ((image.data[i + 1] >> 3) << 5) |
          (image.data[i + 2] >> 3)
      ]++;
    }
  const colors: Color[] = [...reserved];
  const order = [...counts.keys()]
    .filter((key) => counts[key] > 0)
    .sort((a, b) => counts[b] - counts[a]);
  for (const key of order) {
    if (colors.length >= size) break;
    colors.push([
      ((key >> 10) & 31) * 8 + 4,
      ((key >> 5) & 31) * 8 + 4,
      (key & 31) * 8 + 4,
    ]);
  }
  while (colors.length < size) colors.push([0, 0, 0]);
  return colors;
}

type Rect = { x: number; y: number; width: number; height: number };

/** GIF LZW (the omggif scheme): 8-bit indices, codes up to 12 bits, clear when the table fills. */
function lzw(indices: Uint8Array, minCodeSize: number) {
  const out: number[] = [];
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let next = end + 1;
  let size = minCodeSize + 1;
  let buffer = 0;
  let bits = 0;
  const emit = (code: number) => {
    buffer |= code << bits;
    bits += size;
    while (bits >= 8) {
      out.push(buffer & 0xff);
      buffer >>>= 8;
      bits -= 8;
    }
  };
  let table = new Map<number, number>();
  emit(clear);
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const code = table.get(key);
    if (code !== undefined) {
      prefix = code;
      continue;
    }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      next = end + 1;
      size = minCodeSize + 1;
      table = new Map();
    } else {
      if (next >= 1 << size) size++;
      table.set(key, next++);
    }
    prefix = k;
  }
  emit(prefix);
  emit(end);
  if (bits > 0) out.push(buffer & 0xff);
  return Uint8Array.from(out);
}

/** Streams frames into an animated GIF: per-frame palettes, changed-rectangle frames. */
export class GifWriter {
  private readonly parts: Uint8Array[] = [];
  private previous?: Uint8Array;
  frames = 0;
  bytes = 0;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    const header = Buffer.alloc(13);
    header.write("GIF89a", 0, "latin1");
    header.writeUInt16LE(width, 6);
    header.writeUInt16LE(height, 8);
    header[10] = 0; // no global color table
    // NETSCAPE2.0: loop forever.
    const loop = Uint8Array.from([
      0x21,
      0xff,
      0x0b,
      ...Buffer.from("NETSCAPE2.0", "latin1"),
      0x03,
      0x01,
      0x00,
      0x00,
      0x00,
    ]);
    this.push(header);
    this.push(loop);
  }

  private push(part: Uint8Array) {
    this.parts.push(part);
    this.bytes += part.length;
  }

  /** Adds a frame shown for `delayMs`. Returns false when nothing changed (caller extends delay). */
  add(image: Image, delayMs: number) {
    if (image.width !== this.width || image.height !== this.height)
      throw new Error("Frame size differs from the GIF size");
    const data = image.data;
    let rect: Rect = { x: 0, y: 0, width: this.width, height: this.height };
    const previous = this.previous;
    if (previous) {
      let minX = this.width;
      let minY = this.height;
      let maxX = -1;
      let maxY = -1;
      for (let y = 0; y < this.height; y++)
        for (let x = 0; x < this.width; x++) {
          const i = (y * this.width + x) * 4;
          if (
            data[i] !== previous[i] ||
            data[i + 1] !== previous[i + 1] ||
            data[i + 2] !== previous[i + 2]
          ) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      if (maxX < 0) return false;
      rect = {
        x: minX,
        y: minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
      };
    }
    const transparent = previous ? 255 : -1;
    const colors = palette(
      image,
      rect,
      Object.values(overlayColors),
      previous ? 255 : 256,
    );
    const lookup = new Int16Array(32768).fill(-1);
    const nearest = (r: number, g: number, b: number) => {
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      let found = lookup[key];
      if (found < 0) {
        let best = Number.POSITIVE_INFINITY;
        found = 0;
        for (let c = 0; c < colors.length; c++) {
          const dr = colors[c][0] - r;
          const dg = colors[c][1] - g;
          const db = colors[c][2] - b;
          const distance = dr * dr * 3 + dg * dg * 4 + db * db * 2;
          if (distance < best) {
            best = distance;
            found = c;
          }
        }
        lookup[key] = found;
      }
      return found;
    };
    const indices = new Uint8Array(rect.width * rect.height);
    for (let y = 0; y < rect.height; y++)
      for (let x = 0; x < rect.width; x++) {
        const i = ((rect.y + y) * this.width + rect.x + x) * 4;
        indices[y * rect.width + x] =
          previous &&
          data[i] === previous[i] &&
          data[i + 1] === previous[i + 1] &&
          data[i + 2] === previous[i + 2]
            ? transparent
            : nearest(data[i], data[i + 1], data[i + 2]);
      }
    const delay = Math.max(2, Math.min(65535, Math.round(delayMs / 10)));
    const control = Uint8Array.from([
      0x21,
      0xf9,
      0x04,
      (1 << 2) | (transparent >= 0 ? 1 : 0), // disposal 1: keep the frame
      delay & 0xff,
      delay >> 8,
      transparent >= 0 ? transparent : 0,
      0x00,
    ]);
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(rect.x, 1);
    descriptor.writeUInt16LE(rect.y, 3);
    descriptor.writeUInt16LE(rect.width, 5);
    descriptor.writeUInt16LE(rect.height, 7);
    descriptor[9] = 0x80 | 7; // local color table, 256 entries
    const table = new Uint8Array(256 * 3);
    for (const [index, color] of colors.entries()) table.set(color, index * 3);
    const compressed = lzw(indices, 8);
    const blocks: number[] = [8];
    for (let offset = 0; offset < compressed.length; offset += 255) {
      const chunk = compressed.subarray(offset, offset + 255);
      blocks.push(chunk.length, ...chunk);
    }
    blocks.push(0);
    this.push(control);
    this.push(descriptor);
    this.push(table);
    this.push(Uint8Array.from(blocks));
    this.previous = Uint8Array.from(data);
    this.frames++;
    return true;
  }

  /** Rewrites the delay of the last frame (a following identical frame was merged into it). */
  extendLast(delayMs: number) {
    const control = this.parts.at(-4);
    if (control?.[1] !== 0xf9) return;
    const delay = Math.max(2, Math.min(65535, Math.round(delayMs / 10)));
    control[4] = delay & 0xff;
    control[5] = delay >> 8;
  }

  finish() {
    this.push(Uint8Array.from([0x3b]));
    return Buffer.concat(this.parts);
  }
}

/** Structural check of a written GIF: header, blocks, frame rectangles, trailer. */
export function verifyGif(bytes: Uint8Array) {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.toString("latin1", 0, 6) !== "GIF89a")
    throw new Error("Not a GIF89a");
  const width = view.readUInt16LE(6);
  const height = view.readUInt16LE(8);
  let offset = 13;
  if (view[10] & 0x80) offset += 3 * (1 << ((view[10] & 7) + 1));
  let frames = 0;
  const skipBlocks = () => {
    for (;;) {
      if (offset >= view.length) throw new Error("Truncated GIF data block");
      const size = view[offset++];
      if (!size) return;
      offset += size;
    }
  };
  for (;;) {
    if (offset >= view.length) throw new Error("GIF has no trailer");
    const block = view[offset++];
    if (block === 0x3b) break;
    if (block === 0x21) {
      offset++;
      skipBlocks();
    } else if (block === 0x2c) {
      const x = view.readUInt16LE(offset);
      const y = view.readUInt16LE(offset + 2);
      const w = view.readUInt16LE(offset + 4);
      const h = view.readUInt16LE(offset + 6);
      const flags = view[offset + 8];
      offset += 9;
      if (!w || !h || x + w > width || y + h > height)
        throw new Error("GIF frame outside the logical screen");
      if (flags & 0x80) offset += 3 * (1 << ((flags & 7) + 1));
      offset++; // LZW minimum code size
      skipBlocks();
      frames++;
    } else throw new Error(`Unknown GIF block 0x${block.toString(16)}`);
  }
  if (offset !== view.length) throw new Error("Bytes after the GIF trailer");
  return { width, height, frames };
}
