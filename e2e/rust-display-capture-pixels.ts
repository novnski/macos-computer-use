import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Box,
  type DisplayMetadata,
  root,
} from "./rust-display-capture-fixtures.js";
import { signForTests } from "./sign.js";

export async function assertDisplayPixels(
  artifact: string,
  metadata: DisplayMetadata,
  png: Buffer,
  emptyPng: Buffer,
) {
  const probe = resolve(artifact, "private/pixel-probe");
  execFileSync(
    "xcrun",
    ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probe],
    { cwd: root, stdio: "inherit" },
  );
  signForTests(probe);
  const frame = metadata.display.frame;
  const sx = metadata.pixelWidth / frame.width;
  const sy = metadata.pixelHeight / frame.height;
  function pixels(region: Box) {
    const x = Math.floor((region.x - frame.x) * sx);
    const y = Math.floor((region.y - frame.y) * sy);
    return {
      x,
      y,
      width: Math.ceil((region.x + region.width - frame.x) * sx) - x,
      height: Math.ceil((region.y + region.height - frame.y) * sy) - y,
    };
  }
  const secure = metadata.windows.flatMap((window) => window.redactedRegions);
  assert.ok(secure.length > 0);
  const queries = resolve(artifact, "private/queries.json");
  await writeFile(
    queries,
    JSON.stringify({
      classes: {
        green: [0, 176, 79, 24],
        magenta: [255, 0, 255, 16],
        blue: [26, 51, 242, 16],
      },
      regions: [
        ...secure.map((region) => ({ name: "secure", ...pixels(region) })),
        {
          name: "menu-bar",
          x: 0,
          y: 0,
          width: metadata.pixelWidth,
          height: Math.max(1, Math.floor(16 * sy)),
        },
      ],
    }),
  );
  const image = resolve(artifact, "display.png");
  const emptyImage = resolve(artifact, "empty.png");
  await writeFile(image, png);
  await writeFile(emptyImage, emptyPng);
  type Probe = {
    width: number;
    height: number;
    whole: { min: number[]; max: number[]; counts: Record<string, number> };
    regions: { pixels: number; min: number[]; max: number[] }[];
  };
  const data = JSON.parse(
    execFileSync(probe, [image, queries], { encoding: "utf8" }),
  ) as Probe;
  assert.equal(data.width, metadata.pixelWidth);
  assert.equal(data.height, metadata.pixelHeight);
  assert.ok(
    data.whole.counts.green > 20_000,
    "real eligible native green pixels survive",
  );
  assert.equal(
    data.whole.counts.magenta ?? 0,
    0,
    "protected/blocked overlay pixels excluded",
  );
  assert.equal(
    data.whole.counts.blue ?? 0,
    0,
    "never-capture overlay pixels excluded",
  );
  for (const region of data.regions.slice(0, secure.length)) {
    assert.ok(region.pixels > 0);
    assert.deepEqual(region.min, [120, 120, 120]);
    assert.deepEqual(region.max, [120, 120, 120]);
  }
  assert.deepEqual(data.regions.at(-1)?.min, [40, 40, 44]);
  assert.deepEqual(data.regions.at(-1)?.max, [40, 40, 44]);
  const empty = JSON.parse(
    execFileSync(probe, [emptyImage, queries], { encoding: "utf8" }),
  ) as Probe;
  assert.deepEqual(empty.whole.min, [40, 40, 44]);
  assert.deepEqual(empty.whole.max, [40, 40, 44]);
  await writeFile(
    resolve(artifact, "pixels.json"),
    `${JSON.stringify({ display: data, empty }, null, 2)}\n`,
  );
}

export async function assertStackedDisplayPixels(
  artifact: string,
  metadata: DisplayMetadata,
  png: Buffer,
) {
  const front = metadata.windows[0];
  const display = metadata.display.frame;
  const sx = metadata.pixelWidth / display.width;
  const sy = metadata.pixelHeight / display.height;
  const image = resolve(artifact, "stacked.png");
  const queries = resolve(artifact, "private/stacked-queries.json");
  await writeFile(image, png);
  await writeFile(
    queries,
    JSON.stringify({
      classes: { magenta: [255, 0, 255, 16] },
      regions: [
        {
          name: "front-window-interior",
          x: Math.ceil((front.frame.x + 20 - display.x) * sx),
          y: Math.ceil((front.frame.y + 60 - display.y) * sy),
          width: Math.max(1, Math.floor(20 * sx)),
          height: Math.max(1, Math.floor(20 * sy)),
        },
      ],
    }),
  );
  const pixels = JSON.parse(
    execFileSync(resolve(artifact, "private/pixel-probe"), [image, queries], {
      encoding: "utf8",
    }),
  ) as {
    regions: { pixels: number; counts: { magenta?: number } }[];
  };
  assert.ok(pixels.regions[0].pixels > 0);
  assert.equal(
    pixels.regions[0].counts.magenta,
    pixels.regions[0].pixels,
    "eligible front window is composited above the green window",
  );
  await writeFile(
    resolve(artifact, "stacked-pixels.json"),
    `${JSON.stringify(pixels, null, 2)}\n`,
  );
}
