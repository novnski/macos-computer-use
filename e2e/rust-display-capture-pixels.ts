import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertMasksCoverNativeControls,
  expectedSecureMasks,
  type NativePrivacyReceipt,
  nativeMaskPixels,
} from "./rust-capture-mask-oracle.js";
import { type DisplayMetadata, root } from "./rust-display-capture-fixtures.js";
import { signForTests } from "./sign.js";

export async function assertDisplayPixels(
  artifact: string,
  metadata: DisplayMetadata,
  png: Buffer,
  emptyPng: Buffer,
  receipt: NativePrivacyReceipt,
) {
  const probe = resolve(artifact, "private/pixel-probe");
  execFileSync(
    "xcrun",
    ["swiftc", "-swift-version", "5", "e2e/PixelProbe.swift", "-o", probe],
    { cwd: root, stdio: "inherit" },
  );
  signForTests(probe);
  const frame = metadata.display.frame;
  const sy = metadata.pixelHeight / frame.height;
  const secure = expectedSecureMasks(receipt);
  const captured = metadata.windows.find(
    (window) =>
      window.windowId === receipt.windowNumber &&
      window.app.pid === receipt.pid,
  );
  assert.ok(
    captured,
    "independent privacy oracle belongs to a captured window",
  );
  assert.deepEqual(captured.frame, receipt.windowFrame);
  const secureQueries = secure.map((region) => ({
    name: "independent-secure-control-with-padding",
    ...nativeMaskPixels(
      region,
      frame,
      metadata.pixelWidth,
      metadata.pixelHeight,
    ),
  }));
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
        ...secureQueries,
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
  const empty = JSON.parse(
    execFileSync(probe, [emptyImage, queries], { encoding: "utf8" }),
  ) as Probe;
  // Keep the independent oracle, queries and actual measurements even on a failed assertion.
  await writeFile(
    resolve(artifact, "pixels.json"),
    `${JSON.stringify({ oracle: receipt, metadata, secureQueries, display: data, empty }, null, 2)}\n`,
  );
  assertMasksCoverNativeControls(secure, captured.redactedRegions);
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
  assert.equal(data.regions.length, secureQueries.length + 1);
  for (const [index, query] of secureQueries.entries()) {
    const region = data.regions[index];
    assert.equal(
      region.pixels,
      query.width * query.height,
      "no clipped padded pixels",
    );
    assert.deepEqual(region.min, [120, 120, 120]);
    assert.deepEqual(region.max, [120, 120, 120]);
  }
  assert.deepEqual(data.regions.at(-1)?.min, [40, 40, 44]);
  assert.deepEqual(data.regions.at(-1)?.max, [40, 40, 44]);
  assert.deepEqual(empty.whole.min, [40, 40, 44]);
  assert.deepEqual(empty.whole.max, [40, 40, 44]);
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
