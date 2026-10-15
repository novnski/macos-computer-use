import { inflateSync } from "node:zlib";

export type ImageInfo = { mimeType: string; width: number; height: number };

// Bounds for validation work: a 16 MiB file may not expand into an unbounded decode.
const maxRawBytes = 256 * 1024 * 1024;
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function invalid(reason: string): never {
  throw new TypeError(
    `emitImage expects a complete PNG, JPEG, GIF or WebP image (${reason})`,
  );
}

/** PNG: every chunk checksummed, image data decompressed and its size checked. */
function png(data: Buffer): ImageInfo {
  let offset = 8;
  let header:
    | {
        width: number;
        height: number;
        depth: number;
        color: number;
        interlace: number;
      }
    | undefined;
  let palette = false;
  let ended = false;
  const idat: Buffer[] = [];
  while (offset < data.length) {
    if (offset + 12 > data.length) invalid("truncated PNG chunk");
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > data.length) invalid("truncated PNG chunk");
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (
      crc32(data.subarray(offset + 4, offset + 8 + length)) !==
      data.readUInt32BE(offset + 8 + length)
    )
      invalid("PNG checksum mismatch");
    const body = data.subarray(offset + 8, offset + 8 + length);
    offset = end;
    if (!header) {
      if (type !== "IHDR" || length !== 13) invalid("missing PNG header");
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        depth: body[8],
        color: body[9],
        interlace: body[12],
      };
      const depths: Record<number, number[]> = {
        0: [1, 2, 4, 8, 16],
        2: [8, 16],
        3: [1, 2, 4, 8],
        4: [8, 16],
        6: [8, 16],
      };
      if (
        !header.width ||
        !header.height ||
        header.width > 0x7fffffff ||
        header.height > 0x7fffffff ||
        !depths[header.color]?.includes(header.depth) ||
        body[10] !== 0 ||
        body[11] !== 0 ||
        header.interlace > 1
      )
        invalid("unsupported PNG header");
    } else if (type === "PLTE") palette = true;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") {
      ended = true;
      break;
    }
  }
  if (!header || !ended || offset !== data.length)
    invalid("PNG has no end chunk");
  if (!idat.length) invalid("PNG has no image data");
  if (header.color === 3 && !palette) invalid("palette PNG without a palette");
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[header.color] as number;
  const rowBytes = (width: number) =>
    Math.ceil((width * channels * header.depth) / 8);
  const passes = header.interlace
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  // Each pass is `height` rows of a filter byte plus packed pixels. The decoded size is computed
  // arithmetically and bounded before anything proportional to the image is allocated.
  const sizes = passes
    .map(([x, y, dx, dy]) => ({
      height: Math.ceil((header.height - y) / dy),
      row: 1 + rowBytes(Math.ceil((header.width - x) / dx)),
    }))
    .filter((pass) => pass.height > 0 && pass.row > 1);
  const expected = sizes.reduce((sum, pass) => sum + pass.height * pass.row, 0);
  if (expected > maxRawBytes) invalid("PNG is too large to verify");
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    invalid("PNG image data does not decompress");
  }
  if (raw.length !== expected) invalid("PNG image data has the wrong size");
  let position = 0;
  for (const pass of sizes)
    for (let i = 0; i < pass.height; i++, position += pass.row)
      if (raw[position] > 4) invalid("PNG row filter is invalid");
  return { mimeType: "image/png", width: header.width, height: header.height };
}

/**
 * JPEG: one frame with its components, the quantization tables they use, and every scan's header
 * and entropy-coded data, through EOI. Bytes after EOI (such as appended MPF images) are ignored.
 */
function jpeg(data: Buffer): ImageInfo {
  let offset = 2;
  let frame:
    | { width: number; height: number; lossless: boolean; tables: number[] }
    | undefined;
  let components = new Map<number, number>();
  const tables = new Set<number>();
  let scans = 0;
  for (;;) {
    if (offset >= data.length || data[offset] !== 0xff)
      invalid("malformed JPEG marker");
    while (offset < data.length && data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined) invalid("JPEG has no end marker");
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0x00 || marker === 0xd8) invalid("malformed JPEG marker");
    if (offset + 2 > data.length) invalid("truncated JPEG segment");
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length)
      invalid("truncated JPEG segment");
    const body = data.subarray(offset + 2, offset + length);
    offset += length;
    if (marker === 0xdb) {
      if (!body.length) invalid("empty JPEG quantization table");
      for (let at = 0; at < body.length; ) {
        if (body[at] >> 4 > 1 || (body[at] & 15) > 3)
          invalid("malformed JPEG quantization table");
        tables.add(body[at] & 15);
        at += 1 + 64 * ((body[at] >> 4) + 1);
        if (at > body.length) invalid("truncated JPEG quantization table");
      }
    } else if (marker === 0xc4) {
      if (!body.length) invalid("empty JPEG Huffman table");
      for (let at = 0; at < body.length; ) {
        if (body[at] >> 4 > 1 || (body[at] & 15) > 3 || at + 17 > body.length)
          invalid("malformed JPEG Huffman table");
        let symbols = 0;
        for (let i = 1; i <= 16; i++) symbols += body[at + i];
        at += 17 + symbols;
        if (symbols > 256 || at > body.length)
          invalid("truncated JPEG Huffman table");
      }
    } else if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (frame) invalid("JPEG has more than one frame");
      const lossless = (marker & 3) === 3;
      const count = body[5];
      if (
        body.length < 6 ||
        !count ||
        body.length !== 6 + 3 * count ||
        (lossless ? body[0] < 2 || body[0] > 16 : ![8, 12].includes(body[0]))
      )
        invalid("malformed JPEG frame header");
      components = new Map();
      for (let at = 6; at < body.length; at += 3) {
        const [h, v] = [body[at + 1] >> 4, body[at + 1] & 15];
        if (h < 1 || h > 4 || v < 1 || v > 4 || body[at + 2] > 3)
          invalid("malformed JPEG frame component");
        components.set(body[at], body[at + 2]);
      }
      frame = {
        height: body.readUInt16BE(1),
        width: body.readUInt16BE(3),
        lossless,
        tables: [...components.values()],
      };
      if (!frame.width || !frame.height) invalid("JPEG frame has no pixels");
    } else if (marker === 0xda) {
      if (!frame) invalid("JPEG scan before its frame header");
      const count = body[0];
      if (!count || count > 4 || body.length !== 4 + 2 * count)
        invalid("malformed JPEG scan header");
      for (let i = 0; i < count; i++) {
        const table = components.get(body[1 + 2 * i]);
        if (table === undefined)
          invalid("JPEG scan names an unknown component");
        if (!frame.lossless && !tables.has(table))
          invalid("JPEG quantization table is missing");
      }
      // Entropy-coded data runs to the next marker; FF00 is a stuffed byte, FFD0–FFD7 restarts.
      const start = offset;
      while (
        offset + 1 < data.length &&
        !(
          data[offset] === 0xff &&
          data[offset + 1] !== 0 &&
          (data[offset + 1] < 0xd0 || data[offset + 1] > 0xd7)
        )
      )
        offset++;
      if (offset + 1 >= data.length) invalid("JPEG scan is truncated");
      if (offset === start) invalid("JPEG scan has no data");
      scans++;
    }
  }
  if (!frame || !scans) invalid("JPEG has no image data");
  return { mimeType: "image/jpeg", width: frame.width, height: frame.height };
}

/** GIF: color tables and blocks walked to the trailer; every image has a color table, a valid
 * LZW code size and image data. */
function gif(data: Buffer): ImageInfo {
  if (data.length < 13) invalid("truncated GIF");
  const width = data.readUInt16LE(6);
  const height = data.readUInt16LE(8);
  if (!width || !height) invalid("GIF has no pixels");
  const globalTable = (data[10] & 0x80) !== 0;
  let offset = 13 + (globalTable ? 3 * 2 ** ((data[10] & 7) + 1) : 0);
  // Data sub-blocks up to the zero-length terminator; returns how many data bytes they hold.
  const blocks = () => {
    let total = 0;
    for (;;) {
      if (offset >= data.length) invalid("truncated GIF data");
      const size = data[offset++];
      if (size === 0) return total;
      offset += size;
      total += size;
    }
  };
  let images = 0;
  for (;;) {
    if (offset >= data.length) invalid("GIF has no trailer");
    const introducer = data[offset++];
    if (introducer === 0x3b) break;
    if (introducer === 0x21) {
      offset++;
      blocks();
    } else if (introducer === 0x2c) {
      if (offset + 9 > data.length) invalid("truncated GIF image");
      if (!data.readUInt16LE(offset + 4) || !data.readUInt16LE(offset + 6))
        invalid("GIF image has no pixels");
      const packed = data[offset + 8];
      if (!globalTable && !(packed & 0x80))
        invalid("GIF image has no color table");
      offset += 9 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
      if (offset >= data.length) invalid("truncated GIF image");
      const codeSize = data[offset++];
      if (codeSize < 2 || codeSize > 8)
        invalid("GIF image has an invalid code size");
      if (!blocks()) invalid("GIF image has no data");
      images++;
    } else invalid("malformed GIF block");
  }
  if (!images) invalid("GIF has no image");
  return { mimeType: "image/gif", width, height };
}

type Chunk = { id: string; body: Buffer };
/** RIFF chunks between start and end, each padded to an even length. */
function chunks(data: Buffer, start: number, end: number): Chunk[] {
  const result: Chunk[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const length = data.readUInt32LE(offset + 4);
    if (offset + 8 + length > end) invalid("truncated WebP chunk");
    result.push({
      id: data.toString("latin1", offset, offset + 4),
      body: data.subarray(offset + 8, offset + 8 + length),
    });
    offset += 8 + length + (length & 1);
  }
  return result;
}
/** A VP8 (lossy) or VP8L (lossless) bitstream header and the data it announces. */
function webpImage({ id, body }: Chunk) {
  if (id === "VP8 ") {
    const tag = body.length >= 10 ? body.readUIntLE(0, 3) : 0;
    const partition = tag >>> 5;
    if (
      body.length < 10 ||
      tag & 1 ||
      ((tag >> 1) & 7) > 3 ||
      !((tag >> 4) & 1) ||
      !partition ||
      10 + partition > body.length ||
      body[3] !== 0x9d ||
      body[4] !== 0x01 ||
      body[5] !== 0x2a ||
      !(body.readUInt16LE(6) & 0x3fff) ||
      !(body.readUInt16LE(8) & 0x3fff)
    )
      invalid("malformed WebP lossy image");
    return;
  }
  if (body.length <= 5 || body[0] !== 0x2f || body.readUInt32LE(1) >>> 29)
    invalid("malformed WebP lossless image");
}
const isImage = (chunk: Chunk) => chunk.id === "VP8 " || chunk.id === "VP8L";

/** WebP: the simple format's image, or the extended format's image or animation frames, each
 * with a valid bitstream header (compressed pixel data is not decoded). */
function webp(data: Buffer): ImageInfo {
  if (data.length < 20) invalid("truncated WebP");
  const riff = data.readUInt32LE(4) + 8;
  if (riff > data.length || riff < 20) invalid("truncated WebP");
  const list = chunks(data, 12, riff);
  const first = list[0];
  if (!first) invalid("WebP has no image");
  if (isImage(first)) {
    webpImage(first);
    const lossy = first.id === "VP8 ";
    const bits = lossy ? 0 : first.body.readUInt32LE(1);
    return {
      mimeType: "image/webp",
      width: lossy ? first.body.readUInt16LE(6) & 0x3fff : (bits & 0x3fff) + 1,
      height: lossy
        ? first.body.readUInt16LE(8) & 0x3fff
        : ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (first.id !== "VP8X" || first.body.length < 10)
    invalid("malformed WebP header");
  if (first.body[0] & 2) {
    if (!list.some((chunk) => chunk.id === "ANIM" && chunk.body.length >= 6))
      invalid("animated WebP has no animation header");
    const frames = list.filter((chunk) => chunk.id === "ANMF");
    if (!frames.length) invalid("animated WebP has no frames");
    for (const frame of frames) {
      if (frame.body.length < 16) invalid("truncated WebP frame");
      const image = chunks(frame.body, 16, frame.body.length).find(isImage);
      if (!image) invalid("WebP frame has no image");
      webpImage(image);
    }
  } else {
    const image = list.find(isImage);
    if (!image) invalid("WebP has no image");
    webpImage(image);
  }
  return {
    mimeType: "image/webp",
    width: 1 + first.body.readUIntLE(4, 3),
    height: 1 + first.body.readUIntLE(7, 3),
  };
}

/**
 * Identifies an image by its bytes and checks its structure: PNG is fully decompressed; JPEG,
 * GIF and WebP are walked segment by segment (their compressed pixel data is not decoded).
 */
export function validateImage(data: Buffer): ImageInfo {
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return png(data);
  if (data[0] === 0xff && data[1] === 0xd8) return jpeg(data);
  if (/^GIF8[79]a$/.test(data.toString("latin1", 0, 6))) return gif(data);
  if (
    data.toString("latin1", 0, 4) === "RIFF" &&
    data.toString("latin1", 8, 12) === "WEBP"
  )
    return webp(data);
  invalid("unrecognised data");
}
