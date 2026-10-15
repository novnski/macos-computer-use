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
  const rows: number[] = [];
  for (const [x, y, dx, dy] of passes) {
    const width = Math.ceil((header.width - x) / dx);
    const height = Math.ceil((header.height - y) / dy);
    if (width > 0 && height > 0)
      for (let i = 0; i < height; i++) rows.push(1 + rowBytes(width));
  }
  const expected = rows.reduce((sum, row) => sum + row, 0);
  if (expected > maxRawBytes) invalid("PNG is too large to verify");
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    invalid("PNG image data does not decompress");
  }
  if (raw.length !== expected) invalid("PNG image data has the wrong size");
  let position = 0;
  for (const row of rows) {
    if (raw[position] > 4) invalid("PNG row filter is invalid");
    position += row;
  }
  return { mimeType: "image/png", width: header.width, height: header.height };
}

/** JPEG: marker segments walked to a frame header and scan; data must end with EOI. */
function jpeg(data: Buffer): ImageInfo {
  let offset = 2;
  let size: { width: number; height: number } | undefined;
  for (;;) {
    if (offset >= data.length || data[offset] !== 0xff)
      invalid("malformed JPEG marker");
    while (offset < data.length && data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === undefined || marker === 0xd9)
      invalid("JPEG ends before its image data");
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > data.length) invalid("truncated JPEG segment");
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length)
      invalid("truncated JPEG segment");
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker)
    ) {
      if (length < 8) invalid("truncated JPEG frame header");
      size = {
        height: data.readUInt16BE(offset + 3),
        width: data.readUInt16BE(offset + 5),
      };
      if (!size.width || !size.height || !data[offset + 7])
        invalid("JPEG frame has no pixels");
    }
    offset += length;
    if (marker === 0xda) break;
  }
  if (!size) invalid("JPEG has no frame header");
  let end = data.length;
  while (end > offset && data[end - 1] === 0) end--;
  if (end - offset < 3 || data[end - 2] !== 0xff || data[end - 1] !== 0xd9)
    invalid("JPEG has no end marker");
  return { mimeType: "image/jpeg", ...size };
}

/** GIF: color tables and blocks walked to the trailer; at least one image. */
function gif(data: Buffer): ImageInfo {
  if (data.length < 14) invalid("truncated GIF");
  const width = data.readUInt16LE(6);
  const height = data.readUInt16LE(8);
  if (!width || !height) invalid("GIF has no pixels");
  let offset = 13 + (data[10] & 0x80 ? 3 * 2 ** ((data[10] & 7) + 1) : 0);
  const blocks = () => {
    for (;;) {
      if (offset >= data.length) invalid("truncated GIF data");
      const size = data[offset++];
      if (size === 0) return;
      offset += size;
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
      if (offset + 10 > data.length) invalid("truncated GIF image");
      if (!data.readUInt16LE(offset + 4) || !data.readUInt16LE(offset + 6))
        invalid("GIF image has no pixels");
      const packed = data[offset + 8];
      offset += 9 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0) + 1;
      blocks();
      images++;
    } else invalid("malformed GIF block");
  }
  if (!images) invalid("GIF has no image");
  return { mimeType: "image/gif", width, height };
}

/** WebP: RIFF container and an image chunk with dimensions. */
function webp(data: Buffer): ImageInfo {
  if (data.length < 20) invalid("truncated WebP");
  const riff = data.readUInt32LE(4) + 8;
  if (riff > data.length || riff < 20) invalid("truncated WebP");
  let offset = 12;
  let size: { width: number; height: number } | undefined;
  let image = false;
  while (offset + 8 <= riff) {
    const id = data.toString("latin1", offset, offset + 4);
    const length = data.readUInt32LE(offset + 4);
    const body = data.subarray(offset + 8, offset + 8 + length);
    if (offset + 8 + length > riff) invalid("truncated WebP chunk");
    if (id === "VP8 ") {
      if (
        length < 10 ||
        body[3] !== 0x9d ||
        body[4] !== 0x01 ||
        body[5] !== 0x2a
      )
        invalid("malformed WebP image");
      size ??= {
        width: body.readUInt16LE(6) & 0x3fff,
        height: body.readUInt16LE(8) & 0x3fff,
      };
      image = true;
    } else if (id === "VP8L") {
      if (length < 5 || body[0] !== 0x2f) invalid("malformed WebP image");
      const bits = body.readUInt32LE(1);
      size ??= {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
      };
      image = true;
    } else if (id === "VP8X") {
      if (length < 10) invalid("truncated WebP header");
      size = {
        width: 1 + body.readUIntLE(4, 3),
        height: 1 + body.readUIntLE(7, 3),
      };
    } else if (id === "ANMF") image = true;
    offset += 8 + length + (length & 1);
  }
  if (!image || !size?.width || !size.height) invalid("WebP has no image");
  return { mimeType: "image/webp", ...size };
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
