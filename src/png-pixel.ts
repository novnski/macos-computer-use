import { inflateSync } from "node:zlib";

/**
 * One pixel of an 8-bit RGB or RGBA PNG (what the worker's screenshots are), for `app.getPixel`
 * (docs/features/tool-loop.md, section 2e): a model that wanted a colour wrote a screenshot's
 * bytes out as text to decode them itself (macOSWorld 5d72e772, 549 KB in one step).
 */
export function pngPixel(png: Uint8Array, x: number, y: number) {
  const data = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (data.readUInt32BE(0) !== 0x89504e47)
    throw new Error("getPixel needs a PNG screenshot");
  let width = 0;
  let height = 0;
  let channels = 0;
  const parts: Buffer[] = [];
  for (let offset = 8; offset + 8 <= data.length; ) {
    const length = data.readUInt32BE(offset);
    const type = data.toString("latin1", offset + 4, offset + 8);
    const body = data.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const [depth, color, , , interlace] = body.subarray(8, 13);
      channels = color === 6 ? 4 : color === 2 ? 3 : 0;
      if (depth !== 8 || !channels || interlace !== 0)
        throw new Error("getPixel reads 8-bit RGB or RGBA PNGs only");
    } else if (type === "IDAT") parts.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  if (!Number.isInteger(x) || !Number.isInteger(y))
    throw new TypeError("getPixel takes integer pixel coordinates");
  if (x < 0 || y < 0 || x >= width || y >= height)
    throw new RangeError(
      `(${x}, ${y}) is outside the ${width}x${height} screenshot`,
    );
  const raw = inflateSync(Buffer.concat(parts));
  const stride = width * channels;
  let previous = Buffer.alloc(stride);
  let row = Buffer.alloc(stride);
  // Each row's filter may refer to the row above, so rows are unfiltered in order up to y.
  for (let line = 0; line <= y; line++) {
    const start = line * (stride + 1);
    const filter = raw[start];
    for (let i = 0; i < stride; i++) {
      const value = raw[start + 1 + i];
      const left = i >= channels ? row[i - channels] : 0;
      const up = previous[i];
      const corner = i >= channels ? previous[i - channels] : 0;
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
      row[i] = (value + predicted) & 0xff;
    }
    [previous, row] = [row, previous];
  }
  const at = x * channels;
  const [r, g, b] = previous.subarray(at, at + 3);
  const a = channels === 4 ? previous[at + 3] : 255;
  const hex = `#${[r, g, b].map((part) => part.toString(16).padStart(2, "0")).join("")}`;
  return { r, g, b, a, hex };
}
